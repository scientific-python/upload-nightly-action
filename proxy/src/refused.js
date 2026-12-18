// A request the proxy turns down; the message is shown to the caller.
export class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
