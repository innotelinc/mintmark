/**
 * app-store.mjs — the one App Store Connect number more than one file needs.
 *
 * The App Store name lives on the app information's `en-US` localization, and a
 * store file's `app` is what the release writes there. Apple caps it at 30
 * characters, so `asc-create-release.mjs` refuses a longer name before it writes
 * anything, and `tests/store-files.test.mjs` fails a store file that asks for one.
 *
 * It is its own module rather than a constant in the release script because that
 * script is a program: importing it runs it, and a test that wanted the number
 * would send a release at App Store Connect to get it. The test imports this.
 *
 * The name is not copy. It is what appears under the icon and what people search
 * for, so unlike the description there is no room to trim it to fit: a file over
 * the limit has to be given a different name.
 */
export const NAME_LIMIT = 30;
