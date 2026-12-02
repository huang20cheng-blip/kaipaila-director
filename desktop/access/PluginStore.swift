import Foundation
import CryptoKit
import Security
import IOKit
import Darwin

enum StoreError: Error { case storage, busy, protected, record }
let prefix = Data("MUKI-MAC-AESGCM-1\0".utf8)

func send(_ result: [String: Any]) throws {
    var data = try JSONSerialization.data(withJSONObject: result)
    data.append(10)
    try FileHandle.standardOutput.write(contentsOf: data)
}

func deviceID() throws -> String {
    let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
    guard service != 0 else { throw StoreError.storage }
    defer { IOObjectRelease(service) }
    guard let raw = IORegistryEntryCreateCFProperty(service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? String,
          let uuid = UUID(uuidString: raw) else { throw StoreError.storage }
    return SHA256.hash(data: Data(("muki-mac-device-v1\n" + uuid.uuidString.lowercased()).utf8)).map { String(format: "%02x", $0) }.joined()
}

// Only the native process can use the plug-in's Keychain key. It never leaves this function's caller.
func licenseKey(create: Bool = false) throws -> SymmetricKey {
    let item: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "com.muki.studiosrt.mac", kSecAttrAccount as String: "credential-key-v1"]
    var query = item
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound && create {
        let proposed = SymmetricKey(size: .bits256)
        var entry = item
        entry[kSecValueData as String] = proposed.withUnsafeBytes { Data($0) }
        entry[kSecAttrSynchronizable as String] = false
        let added = SecItemAdd(entry as CFDictionary, nil)
        guard added == errSecSuccess || added == errSecDuplicateItem else { throw StoreError.storage }
        return try licenseKey()
    }
    guard status == errSecSuccess, let data = result as? Data, data.count == 32 else { throw StoreError.protected }
    return SymmetricKey(data: data)
}

func checkRecord(_ value: String) throws {
    var token = value
    if value.hasPrefix("{") {
        guard let record = try JSONSerialization.jsonObject(with: Data(value.utf8)) as? [String: Any],
              record.count == 3, record["format"] as? String == "muki-license-cache-v2", record["denials"] is [Any],
              let stored = record["token"] as? String else { throw StoreError.storage }
        if stored.isEmpty { return }
        token = stored
    }
    let parts = token.split(separator: ".", omittingEmptySubsequences: false)
    guard token.utf8.count <= 16384, parts.count == 3 else { throw StoreError.storage }
    var body = String(parts[1]).replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
    body += String(repeating: "=", count: (4 - body.utf8.count % 4) % 4)
    guard let bytes = Data(base64Encoded: body), let claims = try JSONSerialization.jsonObject(with: bytes) as? [String: Any],
          claims["license_id"] is String, claims["device_id"] is String,
          let kind = claims["license_kind"] as? String, ["managed-v1", "perpetual-v1"].contains(kind) else { throw StoreError.storage }
}

func transaction() throws {
    let fm = FileManager.default
    let defaultRoot = fm.homeDirectoryForCurrentUser.appendingPathComponent("Library/Application Support/MUKI/StudioSRT")
    let configured = ProcessInfo.processInfo.environment["MUKI_DATA_DIR"] ?? ""
    let root = configured.isEmpty ? defaultRoot : URL(fileURLWithPath: (configured as NSString).expandingTildeInPath)
    try fm.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let lock = open(root.appendingPathComponent(".license.lock").path, O_RDWR | O_CREAT, 0o600)
    guard lock >= 0 else { throw StoreError.storage }
    defer { close(lock) }
    guard flock(lock, LOCK_EX | LOCK_NB) == 0 else { throw StoreError.busy }
    let file = root.appendingPathComponent("license.jwt.keychain")
    var value = ""
    if fm.fileExists(atPath: file.path) {
        let handle = try FileHandle(forReadingFrom: file)
        defer { try? handle.close() }
        guard let data = try handle.read(upToCount: 65537), data.count <= 65536, data.starts(with: prefix) else { throw StoreError.record }
        let box = try AES.GCM.SealedBox(combined: Data(data.dropFirst(prefix.count)))
        let key = try licenseKey()
        guard let plain = try? AES.GCM.open(box, using: key, authenticating: prefix) else { throw StoreError.protected }
        guard let text = String(data: plain, encoding: .utf8), !text.isEmpty else { throw StoreError.storage }
        try checkRecord(text)
        value = text
    }
    try send(["device": try deviceID(), "value": value, "cache": file.path])
    guard let line = readLine() else { return }
    guard let reply = try JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: String] else { throw StoreError.storage }
    if !reply.isEmpty {
        guard reply.count == 1, let fresh = reply["value"] else { throw StoreError.storage }
        try checkRecord(fresh)
        guard let combined = try AES.GCM.seal(Data(fresh.utf8), using: licenseKey(create: true), authenticating: prefix).combined else { throw StoreError.storage }
        let bytes = prefix + combined
        guard bytes.count <= 65536 else { throw StoreError.storage }
        let temporary = root.appendingPathComponent(".license-" + UUID().uuidString)
        guard fm.createFile(atPath: temporary.path, contents: nil, attributes: [.posixPermissions: 0o600]) else { throw StoreError.storage }
        defer { try? fm.removeItem(at: temporary) }
        let handle = try FileHandle(forWritingTo: temporary)
        try handle.write(contentsOf: bytes)
        try handle.synchronize()
        try handle.close()
        guard rename(temporary.path, file.path) == 0 else { throw StoreError.storage }
    }
    try send(["ok": true])
    _ = readLine()
}

if Array(CommandLine.arguments.dropFirst()) == ["--device-request"] {
    do { try send(["device": try deviceID()]); exit(0) }
    catch { try? send(["error": "device"]); exit(1) }
}
guard CommandLine.arguments.count == 1 else { exit(1) }
do { try transaction() }
catch StoreError.busy { try? send(["error": "busy"]); exit(1) }
catch StoreError.protected { try? send(["error": "protected"]); exit(1) }
catch StoreError.record { try? send(["error": "record"]); exit(1) }
catch { try? send(["error": "store"]); exit(1) }
