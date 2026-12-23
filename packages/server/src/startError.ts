/** The server can not start, and its text tells the owner why. */
export class StartError extends Error {
  constructor(message: string) { super(message); this.name = 'StartError'; }
}
