export const STARTER_TOPICS = [
  "What did you do today?",
  "What is your favorite food?",
  "Where would you like to travel?",
  "What do you like about your job?",
  "What was the last book you read?",
  "What is your favorite way to relax?",
  "Do you prefer mornings or evenings?",
  "What is a hobby you enjoy?",
  "Who is the last person you talked to?",
  "What is your favorite season and why?",
  "What music do you listen to?",
  "What did you have for breakfast?",
  "What is the best trip you have taken?",
  "Do you like cooking?",
  "What is your favorite movie?",
  "What makes you laugh?",
  "What is your hometown like?",
  "What would you like to learn?",
  "How do you usually get to work?",
  "What is your favorite drink?",
  "Do you have any pets?",
  "What is the weather like today?",
  "What was your favorite subject at school?",
  "What do you usually do on weekends?",
  "What is a place you want to visit?",
  "What is the last thing you bought?",
  "Do you prefer coffee or tea?",
  "What is your favorite outdoor activity?",
  "What kind of friend do you value?",
  "What is a goal for this year?",
  "Do you like trying new restaurants?",
  "What was a good moment this week?",
  "What is your favorite app on your phone?",
  "How do you spend your free time?",
  "What is the best meal you have had?",
  "Do you prefer reading or watching films?",
  "What is a skill you would like to improve?",
  "What did you dream about last night?",
  "What is your favorite holiday?",
  "What makes a good conversation for you?",
  "What is something you are proud of?",
];

export function pickStarterTopic(
  previous: string | null = null,
  random: () => number = Math.random,
): string {
  const choices = previous
    ? STARTER_TOPICS.filter((topic) => topic !== previous)
    : STARTER_TOPICS;
  const index = Math.floor(random() * choices.length);
  return choices[Math.min(index, choices.length - 1)];
}
