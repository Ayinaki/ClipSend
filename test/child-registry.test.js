const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  configureChildRegistry,
  recordChild,
  forgetChild,
  clearChildRecord,
  sweepStaleChildren,
  START_TIME_TOLERANCE_MS
} = require('../main/child-registry');

describe('child registry', () => {
  let dir;
  let recordPath;

  const configure = (overrides = {}) => configureChildRegistry({ filePath: recordPath, ...overrides });
  const readRecord = () => JSON.parse(fs.readFileSync(recordPath, 'utf8'));
  const writeRecord = (children) => fs.writeFileSync(recordPath, JSON.stringify({ version: 1, children }), 'utf8');

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clipsend-children-'));
    recordPath = path.join(dir, 'active-children.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    configureChildRegistry({ filePath: null });
  });

  it('is inert until it is pointed at a file', async () => {
    configureChildRegistry({ filePath: null });
    recordChild(4242, 1000);
    expect(fs.existsSync(recordPath)).toBe(false);
    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [] });
  });

  it('writes a child it is told to watch and drops it on forget', () => {
    configure();
    recordChild(4242, 1000);
    recordChild(4243, 1100);
    expect(readRecord().children).toEqual([
      { pid: 4242, startedAt: 1000 },
      { pid: 4243, startedAt: 1100 }
    ]);

    forgetChild(4242);
    expect(readRecord().children).toEqual([{ pid: 4243, startedAt: 1100 }]);

    forgetChild(4243);
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('reads back the record a killed session left behind', async () => {
    writeRecord([{ pid: 500, startedAt: 1_000_000 }]);
    const kill = jest.fn(() => true);

    configure({
      isAlive: () => true,
      kill,
      readStartTimes: async (pids) => new Map(pids.map((pid) => [pid, 1_000_400]))
    });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [500], leftAlone: [] });
    expect(kill).toHaveBeenCalledWith(500);
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('leaves a recycled PID alone', async () => {
    writeRecord([{ pid: 500, startedAt: 1_000_000 }]);
    const kill = jest.fn(() => true);

    configure({
      isAlive: () => true,
      kill,
      readStartTimes: async (pids) => new Map(pids.map((pid) => [pid, 1_000_000 + 60_000]))
    });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [500] });
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('leaves a live child it cannot identify and still clears the record', async () => {
    writeRecord([{ pid: 500, startedAt: 1_000_000 }]);
    const kill = jest.fn(() => true);

    configure({ isAlive: () => true, kill, readStartTimes: async () => new Map() });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [500] });
    expect(kill).not.toHaveBeenCalled();
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('clears a child that already exited without killing anything', async () => {
    writeRecord([{ pid: 500, startedAt: 1_000_000 }]);
    const kill = jest.fn(() => true);
    const readStartTimes = jest.fn(async () => new Map());

    configure({ isAlive: () => false, kill, readStartTimes });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [] });
    expect(kill).not.toHaveBeenCalled();
    expect(readStartTimes).not.toHaveBeenCalled();
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('treats an unreadable record as empty instead of throwing', async () => {
    fs.writeFileSync(recordPath, 'not json', 'utf8');
    configure({ isAlive: () => true, kill: () => true, readStartTimes: async () => new Map() });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [] });
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('ignores malformed entries', async () => {
    writeRecord([{ pid: 'nope' }, { pid: -1, startedAt: 5 }, null]);
    configure({ isAlive: () => true, kill: () => true, readStartTimes: async () => new Map() });

    await expect(sweepStaleChildren()).resolves.toEqual({ killed: [], leftAlone: [] });
  });

  it('clears the record on a normal quit', () => {
    configure();
    recordChild(4242, 1000);
    const startedAt = 1_000_000;
    configure({
      isAlive: () => true,
      kill: () => true,
      readStartTimes: async () => new Map([[4242, startedAt]])
    });
    // A fresh configuration has not loaded the file yet; clear still removes it.
    clearChildRecord();
    expect(fs.existsSync(recordPath)).toBe(false);
  });

  it('uses a five second tolerance for the start time', () => {
    expect(START_TIME_TOLERANCE_MS).toBe(5000);
  });
});
