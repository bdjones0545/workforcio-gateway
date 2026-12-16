// An agent executable receives the message as one argument. Print only the reply.
const message = process.argv[2] ?? '';
const words = message.match(/\S+/gu)?.length ?? 0;
console.log(`${words} ${words === 1 ? 'word' : 'words'}`);
