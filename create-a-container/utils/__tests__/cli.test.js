const { parseArgs } = require('../cli');

describe('parseArgs', () => {
  const argv = process.argv;
  afterEach(() => { process.argv = argv; });

  test('parses --key=value pairs and bare --flags', () => {
    process.argv = ['node', 'script.js', '--container-id=42', '--dry-run', 'positional', '--empty='];
    expect(parseArgs()).toEqual({ 'container-id': '42', 'dry-run': true });
  });
});
