// Published exact counts of n-step self-avoiding walks on the 2D square lattice
// (OEIS A001411). Used to light up reproduced terms on the site as the crowd
// completes every prefix block for a given walk length n.
export const KNOWN_SAW_COUNTS = Object.freeze({
  1: '4',
  2: '12',
  3: '36',
  4: '100',
  5: '284',
  6: '780',
  7: '2172',
  8: '5916',
  9: '16268',
  10: '44100',
  11: '120292',
  12: '324932',
  13: '881500',
  14: '2374444',
  15: '6416596',
  16: '17245332',
  17: '46466676',
  18: '124658732',
  19: '335116620',
  20: '897697164',
  21: '2408806028',
  22: '6444560484',
  23: '17266613812',
  24: '46146397316',
  25: '123481354908',
  26: '329712786220',
  27: '881317491628',
  28: '2351378582244',
  29: '6279396229332',
  30: '16741957935348',
  31: '44673816630956',
  32: '119034997913020',
});

// Lengths beyond the single-laptop direct-enumeration frontier line.
export const FRONTIER_START_N = 33;

export const BAND_META = Object.freeze([
  { n: 20, label: 'Calibration n=20', role: 'seed', known: KNOWN_SAW_COUNTS[20] },
  { n: 21, label: 'Calibration n=21', role: 'seed', known: KNOWN_SAW_COUNTS[21] },
  { n: 22, label: 'Calibration n=22', role: 'seed', known: KNOWN_SAW_COUNTS[22] },
  { n: 27, label: 'Known term n=27', role: 'known', known: KNOWN_SAW_COUNTS[27] },
  { n: 28, label: 'Known term n=28', role: 'known', known: KNOWN_SAW_COUNTS[28] },
  { n: 29, label: 'Known term n=29', role: 'known', known: KNOWN_SAW_COUNTS[29] },
  { n: 30, label: 'Known term n=30', role: 'known', known: KNOWN_SAW_COUNTS[30] },
  { n: 31, label: 'Known term n=31', role: 'known', known: KNOWN_SAW_COUNTS[31] },
  { n: 32, label: 'Known term n=32', role: 'known', known: KNOWN_SAW_COUNTS[32] },
  { n: 33, label: 'Frontier n=33', role: 'frontier', known: null },
  { n: 34, label: 'Deep frontier n=34', role: 'frontier', known: null },
]);
