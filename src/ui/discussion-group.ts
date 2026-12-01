import { homepage } from '../../package.json';

export function discussionGroupButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '加入讨论群';
    button.addEventListener('click', () => window.open(homepage, '_blank', 'noopener,noreferrer'));
    return button;
}
