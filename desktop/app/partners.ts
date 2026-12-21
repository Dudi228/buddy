export const partners = {
  buddy: { name: 'Buddy', avatar: '/brand/bear.webp', description: 'Преподаватель · тренируем фразы' },
  mia: { name: 'Mia', avatar: '/brand/mia.svg', description: 'Бариста · заказываем кофе' },
} as const;

export type Partner = keyof typeof partners;
export type Message = { role: 'user'; text: string } | { role: 'buddy'; text: string; partner: Partner };

export function author(message: Message) {
  return message.role === 'user' ? 'Вы' : partners[message.partner].name;
}
