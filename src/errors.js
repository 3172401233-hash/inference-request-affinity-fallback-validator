export class ScenarioError extends Error {
  constructor(message, details = null) {
    super(message);
    this.name = 'ScenarioError';
    this.details = details;
  }
}
