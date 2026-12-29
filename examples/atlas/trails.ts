import mirror from './art/mirror.svg';
import cedar from './art/cedar.svg';
import crest from './art/crest.svg';

// Fictional trails for the native rendering and interaction example.
export const trails = [
  {
    id:'lake', title:'Mirror Lake', area:'Glacier basin', distance:6.4, rise:410,
    time:'2 h 30', grade:'Moderate', art:mirror, color:'#277369',
    summary:'Follow the creek through a stand of silver fir. Beyond the last switchback, the water opens out beneath the twin peaks.',
    note:'The lake is stillest at first light. Look for the old cedar snag just before the rocky shore.',
    alt:'A red canoe crosses a turquoise lake framed by pines and snowy peaks.',
    profile:'M0 95L14 88 28 85 45 74 66 76 78 64 86 65 95 49 113 41 122 43 127 36 147 30 160 20 176 24 191 13 198 17 215 11 236 21 241 30 253 32 265 41 276 39 284 51 303 58 310 68 321 65 344 81 357 80 379 89 400 95'
  },
  {
    id:'falls', title:'Cedar Falls', area:'North forest', distance:3.2, rise:120,
    time:'1 h 10', grade:'Easy', art:cedar, color:'#51744b',
    summary:'Wander beside the stream as it winds through tall cedars. A short flight of stone steps leads to a pool below the falls.',
    note:'Listen for the waterfall at the bend in the stream. The best view of the twin cascades is from the mossy bank.',
    alt:'Two bright cascades meet in a green pool under a canopy of cedars.',
    profile:'M0 71L25 75 42 71 63 65 75 66 85 70 92 63 107 64 128 58 143 64 160 50 182 48 190 37 201 41 226 39 247 48 262 54 277 52 298 63 310 59 317 71 339 69 361 75 370 71 380 78 400 74'
  },
  {
    id:'ridge', title:'Ember Ridge', area:'West summit', distance:11.8, rise:890,
    time:'5 h 15', grade:'Hard', art:crest, color:'#b85c36',
    summary:'Climb out of the trees onto an open spine of red stone. The final stretch looks west over a succession of folded valleys.',
    note:'Each ridge changes color as the sun drops. The last of the light catches the pale quartz underfoot.',
    alt:'A lone walker looks out across purple and red hills as the sun sets.',
    profile:'M0 101L21 96 36 76 47 81 67 58 78 60 92 42 100 55 116 40 126 28 138 42 152 37 168 24 180 14 189 19 202 7 219 30 230 27 243 44 255 33 264 52 281 61 293 43 304 55 310 73 329 69 350 88 369 84 383 98 400 101'
  }
] as const;
export type Trail = typeof trails[number];
export type Units = 'km' | 'mi';

export function length(km:number, units:Units) {
  return (units === 'mi' ? km / 1.609344 : km).toFixed(1)+' '+units;
}
export function climb(meters:number, units:Units) {
  return units === 'mi' ? Math.round(meters / 0.3048)+' ft' : meters+' m';
}
