/** What an automation pull step or watch reading throws when the user can
 *  fix it with one click — the run surfaces `failure` as that click. Lives
 *  apart from the extension registry so an extension's runner can throw it
 *  without importing the registry that imports the extension. */
export class AutomationPullError extends Error {
  failure?: 'reconnect'
  constructor(message: string, failure?: 'reconnect') {
    super(message)
    this.failure = failure
  }
}
