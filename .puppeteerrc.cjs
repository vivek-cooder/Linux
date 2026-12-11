const { join } = require('node:path');

/**
 * Store Puppeteer browsers inside the project directory so hosts like Render
 * preserve the Chrome binary between build and runtime.
 * @type {import("puppeteer").Configuration}
 */
module.exports = {
  cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
};
