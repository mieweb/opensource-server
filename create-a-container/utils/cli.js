/**
 * CLI utility functions for job scripts
 */

/**
 * Parse command line arguments in --key=value format. A bare --flag is
 * parsed as true.
 * @returns {object} Parsed arguments as key-value pairs
 */
function parseArgs() {
  const args = {};
  for (const arg of process.argv.slice(2)) {
    const match = arg.match(/^--([^=]+)=(.+)$/);
    if (match) {
      args[match[1]] = match[2];
    } else if (/^--[^=]+$/.test(arg)) {
      args[arg.slice(2)] = true;
    }
  }
  return args;
}

module.exports = {
  parseArgs
};
