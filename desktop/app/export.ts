export function downloadConversation(lines: { author: string; text: string }[]) {
  const markdown = lines.map(({ author, text }) => `## ${author}\n\n${text}`).join('\n\n') + '\n';
  const file = new Blob([markdown], { type: 'text/markdown;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = 'buddy.md';
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}
