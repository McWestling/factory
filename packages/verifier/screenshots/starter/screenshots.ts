// Tells Verifier screenshots (scripts/factory-verifier-screenshots/) how to seed, start and sign in to this app.
// Setup wrote this starter and never overwrites it. Replace each value with this project's own.
export default {
  // Where the app answers while screenshots run. Page paths in figures and --page are relative to it.
  baseURL: 'http://localhost:3000',
  // Shell command, run from the project root, that resets the database to known data before every run,
  // such as 'npm run db:seed'. Until filled in, it stops every run before anything else starts.
  seed: 'echo "Fill in seed in .factory/screenshots.ts" >&2; exit 1',
  start: {
    // Shell command that starts the app. Screenshots always stop it afterward.
    command: 'npm run start',
    // A URL that answers once the app is up.
    url: 'http://localhost:3000',
    // Optional: milliseconds to wait for url before giving up.
    timeout: 60_000,
    // Optional: extra environment variables for the start command.
    env: {},
  },
  // Signs `person` in on a fresh Playwright browser context without a real identity provider:
  // for example a test-only request header, or the sign-in form with a seeded password.
  async signIn(context, person) {
    throw new Error(`.factory/screenshots.ts: fill in signIn to sign in as ${person}`);
  },
  // Folder of Help articles whose figures run.ts shoots. PR evidence needs none.
  articles: 'docs/help',
  // Folder that figures' desktop: and mobile: image paths are relative to.
  imageRoot: 'public',
  // Optional: the person a shot signs in as when it names none. Without it, such shots stay signed out.
  defaultPerson: 'alice',
  // Optional: viewport sizes in CSS pixels. These are the defaults.
  viewports: { desktop: { width: 1280, height: 800 }, mobile: { width: 390, height: 844 } },
  // Optional: pixels of space kept around a crop.
  cropPadding: 16,
};
