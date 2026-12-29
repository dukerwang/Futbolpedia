/**
 * Generates Chrome Web Store & Edge Add-ons store listing graphics in `extension/store-assets/`:
 *  - screenshot-1-dossier.png (1280x800)
 *  - screenshot-2-context-menu.png (1280x800)
 *  - screenshot-3-editions-dark.png (1280x800)
 *  - promo-small-440x280.png (440x280)
 *
 * Uses satori + @resvg/resvg-wasm and Futbolpedia's bundled fonts, so it runs offline with zero
 * native dependencies. Run with: npx tsx scripts/generate-store-assets.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import satori from 'satori';
import { initWasm, Resvg } from '@resvg/resvg-wasm';

const require = createRequire(import.meta.url);
const font = (pkg: string, file: string): Buffer => readFileSync(require.resolve(`${pkg}/files/${file}`));

type Node = { type: string; props: Record<string, unknown> };
type Child = Node | string | null | undefined | false;

function img(src: string, size: number): Node {
  return { type: 'img', props: { src, width: size, height: size, style: { display: 'flex' } } };
}

function h(type: string, style: Record<string, unknown>, ...children: Child[]): Node {
  const kids = children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false);
  return {
    type,
    props: {
      style: { display: 'flex', boxSizing: 'border-box', ...style },
      children: kids.length === 1 ? kids[0] : kids,
    },
  };
}

function loadFonts(): Parameters<typeof satori>[1]['fonts'] {
  const list: Parameters<typeof satori>[1]['fonts'] = [];
  for (const subset of ['latin', 'latin-ext']) {
    list.push(
      { name: 'Playfair Display', data: font('@fontsource/playfair-display', `playfair-display-${subset}-700-normal.woff`), weight: 700, style: 'normal' },
      { name: 'Playfair Display', data: font('@fontsource/playfair-display', `playfair-display-${subset}-700-italic.woff`), weight: 700, style: 'italic' },
      { name: 'Inter', data: font('@fontsource/inter', `inter-${subset}-400-normal.woff`), weight: 400, style: 'normal' },
      { name: 'Inter', data: font('@fontsource/inter', `inter-${subset}-600-normal.woff`), weight: 600, style: 'normal' },
      { name: 'JetBrains Mono', data: font('@fontsource/jetbrains-mono', `jetbrains-mono-${subset}-500-normal.woff`), weight: 500, style: 'normal' },
    );
  }
  return list;
}

const C = {
  cream: '#F5F2E9',
  paper: '#FFFEFA',
  sand: '#EBE8DE',
  rule: '#D6D3CA',
  ink: '#1A1F2E',
  muted: '#66635D',
  emerald: '#059669',
  emeraldLight: '#34D399',
  emeraldSoft: 'rgba(16, 185, 129, 0.14)',
  prime: '#9A7424',
  primeLight: '#D9B061',
  primeSoft: 'rgba(194, 154, 69, 0.16)',
  era: '#3F63A8',
  eraLight: '#93AEE3',
  eraSoft: 'rgba(107, 140, 207, 0.16)',
  darkBg: '#1A1F2E',
  darkSurface: '#252B3D',
  darkAlt: '#2C3344',
  darkRule: '#3E4559',
  darkInk: '#FAF9F6',
  darkMuted: '#A8AEBC',
};

function iconDataUri(): string {
  const png = readFileSync(path.join(process.cwd(), 'extension/icons/icon-128.png'));
  return `data:image/png;base64,${png.toString('base64')}`;
}

function browserChrome(url: string, dark = false): Node {
  return h(
    'div',
    {
      height: 44,
      width: '100%',
      alignItems: 'center',
      justifyContent: 'space-between',
      padding: '0 18px',
      backgroundColor: dark ? '#131722' : '#E7E4DA',
      borderBottom: `1px solid ${dark ? C.darkRule : C.rule}`,
    },
    h(
      'div',
      { gap: 8, alignItems: 'center' },
      h('div', { width: 11, height: 11, borderRadius: 99, backgroundColor: '#E06C65' }),
      h('div', { width: 11, height: 11, borderRadius: 99, backgroundColor: '#E5BF5B' }),
      h('div', { width: 11, height: 11, borderRadius: 99, backgroundColor: '#5CC169' }),
    ),
    h(
      'div',
      {
        width: 540,
        height: 26,
        alignItems: 'center',
        padding: '0 12px',
        backgroundColor: dark ? C.darkSurface : C.paper,
        border: `1px solid ${dark ? C.darkRule : C.rule}`,
        color: dark ? C.darkMuted : C.muted,
        fontSize: 12,
        fontFamily: 'Inter',
      },
      url,
    ),
    h(
      'div',
      { gap: 10, alignItems: 'center' },
      h(
        'div',
        {
          padding: '3px 8px',
          backgroundColor: dark ? C.darkSurface : C.paper,
          border: `1px solid ${C.emerald}`,
          color: dark ? C.emeraldLight : C.emerald,
          fontSize: 11,
          fontWeight: 600,
          fontFamily: 'Inter',
        },
        'Futbolpedia Scout',
      ),
    ),
  );
}

function attrBar(label: string, val: number, dark = false): Node {
  return h(
    'div',
    { flexDirection: 'column', width: 162, gap: 4 },
    h(
      'div',
      { justifyContent: 'space-between', fontSize: 12, fontFamily: 'Inter', color: dark ? C.darkInk : C.ink },
      h('span', {}, label),
      h('span', { fontFamily: 'JetBrains Mono', fontWeight: 500 }, String(val)),
    ),
    h(
      'div',
      { height: 4, width: '100%', backgroundColor: dark ? C.darkAlt : C.sand },
      h('div', { height: 4, width: `${val}%`, backgroundColor: dark ? C.emeraldLight : C.emerald }),
    ),
  );
}

/** Screenshot 1: Editorial article + Side Panel dossier preview (Light mode). */
function screenshot1(logoUri: string): Node {
  return h(
    'div',
    {
      width: 1280,
      height: 800,
      flexDirection: 'column',
      backgroundColor: C.ink,
      padding: '34px 44px 40px',
      fontFamily: 'Inter',
    },
    // Top marketing caption
    h(
      'div',
      { justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 22 },
      h(
        'div',
        { flexDirection: 'column', gap: 6 },
        h(
          'div',
          { fontFamily: 'Playfair Display', fontSize: 34, fontWeight: 700, color: C.darkInk },
          'Instant football scouting dossiers beside any page',
        ),
        h(
          'div',
          { fontSize: 15, color: C.darkMuted },
          'Check calibrated 1–99 all-era ratings, attributes, and scout profiles without leaving your tab.',
        ),
      ),
      h(
        'div',
        { alignItems: 'center', gap: 10 },
        img(logoUri, 32),
        h('span', { fontFamily: 'Playfair Display', fontSize: 20, fontWeight: 700, color: C.cream }, 'Futbolpedia'),
      ),
    ),
    // Browser window mockup
    h(
      'div',
      {
        flex: 1,
        flexDirection: 'column',
        border: `1px solid ${C.darkRule}`,
        backgroundColor: C.paper,
        overflow: 'hidden',
      },
      browserChrome('thefootballdispatch.com/tactics/north-london-wide-play'),
      h(
        'div',
        { flex: 1, flexDirection: 'row' },
        // Left: web article
        h(
          'div',
          {
            flex: 1,
            flexDirection: 'column',
            padding: '36px 46px',
            backgroundColor: '#FFFFFF',
            borderRight: `1px solid ${C.rule}`,
            gap: 16,
          },
          h('div', { fontSize: 12, fontWeight: 600, color: C.emerald, letterSpacing: '0.08em' }, 'PREMIER LEAGUE ANALYSIS'),
          h(
            'div',
            { fontFamily: 'Playfair Display', fontSize: 32, fontWeight: 700, color: C.ink, lineHeight: 1.18 },
            'How Arsenal tilt every match through the right half-space',
          ),
          h('div', { fontSize: 13, color: C.muted }, 'Matchweek Tactical Briefing · 6 min read'),
          h('div', { height: 1, width: '100%', backgroundColor: '#EAE8E1' }),
          h(
            'div',
            { fontSize: 16, lineHeight: 1.7, color: '#2E3340', flexDirection: 'column', gap: 14 },
            h(
              'div',
              { flexWrap: 'wrap', gap: 5 },
              h('span', {}, 'Even when opponents double up on the touchline,'),
              h('span', { backgroundColor: '#D1FAE5', color: C.ink, padding: '0 4px', fontWeight: 600 }, 'Bukayo Saka'),
              h('span', {}, 'dictates the tempo of the final third with his balance, ball-carrying, and left-footed cutbacks.'),
            ),
            h(
              'div',
              {},
              'His decision-making under tight pressure turns routine wide isolations into high-value chances, drawing two defenders before slipping an inside pass into the channel.',
            ),
            h(
              'div',
              {},
              'Across the season, few wingers match his blend of ball retention, final-ball delivery, and defensive work rate out of possession.',
            ),
          ),
        ),
        // Right: Side Panel (400px)
        h(
          'div',
          {
            width: 410,
            flexDirection: 'column',
            backgroundColor: C.cream,
          },
          // Panel header
          h(
            'div',
            {
              padding: '12px 16px',
              backgroundColor: C.paper,
              borderBottom: `1px solid ${C.rule}`,
              justifyContent: 'space-between',
              alignItems: 'center',
            },
            h(
              'div',
              { alignItems: 'center', gap: 8 },
              img(logoUri, 22),
              h('span', { fontFamily: 'Playfair Display', fontSize: 17, fontWeight: 700, color: C.ink }, 'Futbolpedia'),
            ),
            h('span', { fontSize: 12, fontWeight: 600, color: C.emerald }, 'futbolpedia.org'),
          ),
          // Dossier sheet
          h(
            'div',
            { padding: 16, flexDirection: 'column', gap: 12 },
            h(
              'div',
              {
                flexDirection: 'column',
                backgroundColor: C.paper,
                border: `1px solid ${C.rule}`,
                padding: 16,
                gap: 12,
              },
              // Header row
              h(
                'div',
                { justifyContent: 'space-between', alignItems: 'flex-start', paddingBottom: 12, borderBottom: `1px solid ${C.rule}` },
                h(
                  'div',
                  { flexDirection: 'column', gap: 4 },
                  h(
                    'div',
                    {
                      padding: '2px 8px',
                      borderRadius: 99,
                      backgroundColor: C.emeraldSoft,
                      border: `1px solid ${C.emerald}`,
                      color: C.emerald,
                      fontSize: 11,
                      fontWeight: 600,
                      alignSelf: 'flex-start',
                    },
                    'Current Form · 2026–27',
                  ),
                  h('div', { fontFamily: 'Playfair Display', fontSize: 23, fontWeight: 700, color: C.ink }, 'Bukayo Saka'),
                  h('div', { fontSize: 12, color: C.muted }, 'RW · Arsenal · Age 25 · England'),
                  h('div', { fontSize: 12, fontWeight: 600, color: C.ink }, 'Complete Inverted Winger'),
                ),
                h(
                  'div',
                  { flexDirection: 'column', alignItems: 'flex-end' },
                  h('div', { fontFamily: 'JetBrains Mono', fontSize: 34, fontWeight: 500, color: '#5E8C74' }, '90'),
                  h('div', { fontFamily: 'JetBrains Mono', fontSize: 11, color: C.muted }, 'POT 92'),
                  h('div', { fontSize: 11, fontWeight: 600, color: C.muted }, 'WORLD-CLASS'),
                ),
              ),
              // CTAs
              h(
                'div',
                { gap: 8 },
                h(
                  'div',
                  { flex: 1, justifyContent: 'center', padding: '8px 0', backgroundColor: C.ink, color: C.cream, fontSize: 12, fontWeight: 600 },
                  'Open full dossier',
                ),
                h(
                  'div',
                  { flex: 1, justifyContent: 'center', padding: '8px 0', border: `1px solid ${C.rule}`, color: C.ink, fontSize: 12, fontWeight: 600 },
                  'Scout / Rate',
                ),
              ),
              // Attributes
              h(
                'div',
                { flexDirection: 'column', gap: 8, paddingTop: 10, borderTop: `1px solid ${C.rule}` },
                h('div', { fontSize: 11, fontWeight: 600, color: C.muted, letterSpacing: '0.08em' }, 'KEY ATTRIBUTES'),
                h('div', { justifyContent: 'space-between' }, attrBar('Dribbling', 91), attrBar('Delivery', 90)),
                h('div', { justifyContent: 'space-between' }, attrBar('Composure', 90), attrBar('First Touch', 91)),
                h('div', { justifyContent: 'space-between' }, attrBar('Football IQ', 90), attrBar('Retention', 89)),
              ),
              // Strengths
              h(
                'div',
                { flexDirection: 'column', gap: 6, paddingTop: 10, borderTop: `1px solid ${C.rule}` },
                h('div', { fontSize: 11, fontWeight: 600, color: C.muted, letterSpacing: '0.08em' }, 'STRENGTHS'),
                h('div', { fontSize: 12, color: C.ink }, '• 1v1 Ball-Carrying: Beats doubles cleanly off either shoulder.'),
                h('div', { fontSize: 12, color: C.ink }, '• Final-Ball Variety: Whipped crosses, cutbacks, and far-post curlers.'),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Screenshot 2: Highlight player name -> right-click "Scout on Futbolpedia". */
function screenshot2(logoUri: string): Node {
  return h(
    'div',
    {
      width: 1280,
      height: 800,
      flexDirection: 'column',
      backgroundColor: C.cream,
      padding: '34px 44px 40px',
      fontFamily: 'Inter',
    },
    h(
      'div',
      { justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 22 },
      h(
        'div',
        { flexDirection: 'column', gap: 6 },
        h(
          'div',
          { fontFamily: 'Playfair Display', fontSize: 34, fontWeight: 700, color: C.ink },
          'Highlight any player name, right-click to scout',
        ),
        h(
          'div',
          { fontSize: 15, color: C.muted },
          'Works on transfer reports, match threads, stats tables, and Wikipedia with zero page injection.',
        ),
      ),
      h(
        'div',
        { alignItems: 'center', gap: 10 },
        img(logoUri, 32),
        h('span', { fontFamily: 'Playfair Display', fontSize: 20, fontWeight: 700, color: C.ink }, 'Futbolpedia'),
      ),
    ),
    h(
      'div',
      {
        flex: 1,
        flexDirection: 'column',
        border: `1px solid ${C.rule}`,
        backgroundColor: C.paper,
        overflow: 'hidden',
      },
      browserChrome('transfernotes.org/premier-league/midfielders'),
      h(
        'div',
        { flex: 1, flexDirection: 'row', position: 'relative' },
        // Left table
        h(
          'div',
          {
            flex: 1,
            flexDirection: 'column',
            padding: '34px 42px',
            backgroundColor: '#FFFFFF',
            borderRight: `1px solid ${C.rule}`,
            gap: 14,
          },
          h('div', { fontFamily: 'Playfair Display', fontSize: 26, fontWeight: 700, color: C.ink }, 'Premier League Chance Creators'),
          h(
            'div',
            { flexDirection: 'column', border: `1px solid ${C.rule}` },
            ...([
              ['Player', 'Club', 'Pos', 'Key Passes / 90', false],
              ['Martin Ødegaard', 'Arsenal', 'CAM', '3.4', true],
              ['Cole Palmer', 'Chelsea', 'CAM', '3.1', false],
              ['Bruno Fernandes', 'Man United', 'CAM', '3.0', false],
              ['Phil Foden', 'Man City', 'RW', '2.5', false],
            ] as const).map(([name, club, pos, kp, selected], idx) =>
              h(
                'div',
                {
                  padding: '13px 16px',
                  backgroundColor: idx === 0 ? C.cream : '#FFFFFF',
                  borderBottom: idx < 4 ? `1px solid ${C.rule}` : 'none',
                  fontSize: idx === 0 ? 12 : 14,
                  fontWeight: idx === 0 ? 600 : 400,
                  color: idx === 0 ? C.muted : C.ink,
                  alignItems: 'center',
                },
                h(
                  'div',
                  { width: 220 },
                  selected
                    ? h('span', { backgroundColor: '#BFDBFE', color: C.ink, padding: '2px 6px', fontWeight: 600 }, name)
                    : h('span', {}, name),
                ),
                h('div', { width: 150 }, club),
                h('div', { width: 80 }, pos),
                h('div', { width: 140, fontFamily: idx === 0 ? 'Inter' : 'JetBrains Mono' }, kp),
              ),
            ),
          ),
          // Context menu popover
          h(
            'div',
            {
              marginLeft: 170,
              marginTop: -120,
              width: 310,
              flexDirection: 'column',
              backgroundColor: '#FFFFFF',
              border: `1px solid ${C.rule}`,
              padding: '6px 0',
              boxShadow: '0 12px 30px rgba(26, 31, 46, 0.18)',
            },
            h('div', { padding: '8px 14px', fontSize: 13, color: C.muted }, 'Copy'),
            h('div', { padding: '8px 14px', fontSize: 13, color: C.muted }, 'Search Google for "Martin Ødegaard"'),
            h('div', { height: 1, backgroundColor: C.rule, margin: '4px 0' }),
            h(
              'div',
              {
                padding: '9px 14px',
                backgroundColor: C.emeraldSoft,
                alignItems: 'center',
                gap: 8,
                fontSize: 13,
                fontWeight: 600,
                color: C.ink,
              },
              img(logoUri, 16),
              h('span', {}, 'Scout "Martin Ødegaard" on Futbolpedia'),
            ),
          ),
        ),
        // Right Side Panel search result
        h(
          'div',
          { width: 410, flexDirection: 'column', backgroundColor: C.cream },
          h(
            'div',
            {
              padding: '12px 16px',
              backgroundColor: C.paper,
              borderBottom: `1px solid ${C.rule}`,
              justifyContent: 'space-between',
              alignItems: 'center',
            },
            h(
              'div',
              { alignItems: 'center', gap: 8 },
              img(logoUri, 22),
              h('span', { fontFamily: 'Playfair Display', fontSize: 17, fontWeight: 700, color: C.ink }, 'Futbolpedia'),
            ),
            h('span', { fontSize: 12, fontWeight: 600, color: C.emerald }, 'futbolpedia.org'),
          ),
          h(
            'div',
            { padding: '12px 16px', borderBottom: `1px solid ${C.rule}` },
            h(
              'div',
              {
                padding: '9px 12px',
                backgroundColor: C.paper,
                border: `1px solid ${C.emerald}`,
                fontFamily: 'Playfair Display',
                fontStyle: 'italic',
                fontSize: 14,
                color: C.ink,
              },
              'Martin Ødegaard',
            ),
          ),
          h(
            'div',
            { padding: 16, flexDirection: 'column', gap: 10 },
            h('div', { fontSize: 11, fontWeight: 600, color: C.muted, letterSpacing: '0.08em' }, 'INSTANT MATCH'),
            h(
              'div',
              { backgroundColor: C.paper, border: `1px solid ${C.emerald}`, padding: 14, gap: 12, alignItems: 'center' },
              h(
                'div',
                {
                  width: 44,
                  height: 44,
                  justifyContent: 'center',
                  alignItems: 'center',
                  border: `1px solid ${C.rule}`,
                  backgroundColor: C.cream,
                  fontFamily: 'JetBrains Mono',
                  fontSize: 19,
                  fontWeight: 500,
                  color: '#5E8C74',
                },
                '90',
              ),
              h(
                'div',
                { flexDirection: 'column', gap: 3 },
                h('div', { fontFamily: 'Playfair Display', fontSize: 17, fontWeight: 700, color: C.ink }, 'Martin Ødegaard'),
                h('div', { fontSize: 12, color: C.muted }, 'CAM · Arsenal · Age 27 · Norway'),
                h('div', { fontSize: 11, fontWeight: 600, color: C.emerald }, 'Current Form · Vision 94 · Football IQ 92'),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Screenshot 3: Dark mode all-era edition switching (Prime vs Era) + search. */
function screenshot3(logoUri: string): Node {
  return h(
    'div',
    {
      width: 1280,
      height: 800,
      flexDirection: 'column',
      backgroundColor: '#111520',
      padding: '34px 44px 40px',
      fontFamily: 'Inter',
    },
    h(
      'div',
      { justifyContent: 'space-between', alignItems: 'flex-end', marginBottom: 22 },
      h(
        'div',
        { flexDirection: 'column', gap: 6 },
        h(
          'div',
          { fontFamily: 'Playfair Display', fontSize: 34, fontWeight: 700, color: C.darkInk },
          'Compare Current Form, Prime, Era, and Season cards',
        ),
        h(
          'div',
          { fontSize: 15, color: C.darkMuted },
          'Every published edition sits on one all-era scale, with automatic dark mode support.',
        ),
      ),
      h(
        'div',
        { alignItems: 'center', gap: 10 },
        img(logoUri, 32),
        h('span', { fontFamily: 'Playfair Display', fontSize: 20, fontWeight: 700, color: C.cream }, 'Futbolpedia'),
      ),
    ),
    h(
      'div',
      {
        flex: 1,
        flexDirection: 'column',
        border: `1px solid ${C.darkRule}`,
        backgroundColor: C.darkBg,
        overflow: 'hidden',
      },
      browserChrome('en.wikipedia.org/wiki/Thierry_Henry', true),
      h(
        'div',
        { flex: 1, flexDirection: 'row' },
        // Left: dark mode search preview / recent list
        h(
          'div',
          {
            flex: 1,
            flexDirection: 'column',
            padding: '34px 44px',
            backgroundColor: '#161B28',
            borderRight: `1px solid ${C.darkRule}`,
            gap: 16,
          },
          h('div', { fontSize: 12, fontWeight: 600, color: C.primeLight, letterSpacing: '0.08em' }, 'ALL-ERA ARCHIVE'),
          h(
            'div',
            { fontFamily: 'Playfair Display', fontSize: 30, fontWeight: 700, color: C.darkInk },
            'One calibrated 1–99 standard across football history',
          ),
          h(
            'div',
            { fontSize: 15, lineHeight: 1.65, color: C.darkMuted },
            'Switch directly between a legend’s Prime peak, a specific club Era, or a single standout Season inside the side panel, then open Futbolpedia to debate the numbers with the analyst.',
          ),
          h(
            'div',
            { flexDirection: 'column', gap: 10, marginTop: 8 },
            ...([
              ['95', 'Thierry Henry', 'Prime · 2002–05 · Arsenal', C.primeLight],
              ['93', 'Rodri', 'Current Form · 2026–27 · Man City', C.emeraldLight],
              ['91', 'Pedri', 'Current Form · 2026–27 · Barcelona', C.emeraldLight],
            ] as const).map(([ovr, name, meta, tone]) =>
              h(
                'div',
                {
                  padding: '12px 14px',
                  backgroundColor: C.darkSurface,
                  border: `1px solid ${C.darkRule}`,
                  alignItems: 'center',
                  gap: 14,
                },
                h(
                  'div',
                  {
                    width: 44,
                    height: 36,
                    justifyContent: 'center',
                    alignItems: 'center',
                    backgroundColor: C.darkBg,
                    border: `1px solid ${C.darkRule}`,
                    fontFamily: 'JetBrains Mono',
                    fontSize: 18,
                    fontWeight: 500,
                    color: tone,
                  },
                  ovr,
                ),
                h(
                  'div',
                  { flexDirection: 'column', gap: 2 },
                  h('div', { fontFamily: 'Playfair Display', fontSize: 17, fontWeight: 700, color: C.darkInk }, name),
                  h('div', { fontSize: 12, color: C.darkMuted }, meta),
                ),
              ),
            ),
          ),
        ),
        // Right: Dark mode Side Panel detail with edition switcher
        h(
          'div',
          { width: 410, flexDirection: 'column', backgroundColor: C.darkBg },
          h(
            'div',
            {
              padding: '12px 16px',
              backgroundColor: C.darkSurface,
              borderBottom: `1px solid ${C.darkRule}`,
              justifyContent: 'space-between',
              alignItems: 'center',
            },
            h(
              'div',
              { alignItems: 'center', gap: 8 },
              img(logoUri, 22),
              h('span', { fontFamily: 'Playfair Display', fontSize: 17, fontWeight: 700, color: C.darkInk }, 'Futbolpedia'),
            ),
            h('span', { fontSize: 12, fontWeight: 600, color: C.emeraldLight }, 'futbolpedia.org'),
          ),
          h(
            'div',
            { padding: 16, flexDirection: 'column' },
            h(
              'div',
              {
                flexDirection: 'column',
                backgroundColor: C.darkSurface,
                border: `1px solid ${C.darkRule}`,
                padding: 16,
                gap: 12,
              },
              h(
                'div',
                { justifyContent: 'space-between', paddingBottom: 12, borderBottom: `1px solid ${C.darkRule}` },
                h(
                  'div',
                  { flexDirection: 'column', gap: 4 },
                  h(
                    'div',
                    {
                      padding: '2px 8px',
                      borderRadius: 99,
                      backgroundColor: C.primeSoft,
                      border: `1px solid ${C.primeLight}`,
                      color: C.primeLight,
                      fontSize: 11,
                      fontWeight: 600,
                      alignSelf: 'flex-start',
                    },
                    'Prime · 2002–05',
                  ),
                  h('div', { fontFamily: 'Playfair Display', fontSize: 23, fontWeight: 700, color: C.darkInk }, 'Thierry Henry'),
                  h('div', { fontSize: 12, color: C.darkMuted }, 'ST · Arsenal · France'),
                  h('div', { fontSize: 12, fontWeight: 600, color: C.darkInk }, 'Complete Inside Forward'),
                ),
                h(
                  'div',
                  { flexDirection: 'column', alignItems: 'flex-end' },
                  h('div', { fontFamily: 'JetBrains Mono', fontSize: 34, fontWeight: 500, color: C.emeraldLight }, '95'),
                  h('div', { fontFamily: 'JetBrains Mono', fontSize: 11, color: C.darkMuted }, 'POT 95'),
                  h('div', { fontSize: 11, fontWeight: 600, color: C.darkMuted }, 'WORLD-CLASS ELITE'),
                ),
              ),
              // Edition switcher tabs
              h(
                'div',
                { gap: 8, paddingBottom: 10, borderBottom: `1px solid ${C.darkRule}` },
                h('div', { padding: '5px 10px', backgroundColor: C.darkInk, color: C.darkBg, fontSize: 11, fontWeight: 600 }, 'Prime 2002–05 · 95'),
                h('div', { padding: '5px 10px', border: `1px solid ${C.darkRule}`, color: C.darkInk, fontSize: 11, fontWeight: 600 }, 'Barcelona Era · 88'),
              ),
              h(
                'div',
                { flexDirection: 'column', gap: 8 },
                h('div', { fontSize: 11, fontWeight: 600, color: C.darkMuted, letterSpacing: '0.08em' }, 'SIGNATURE ATTRIBUTES'),
                h('div', { justifyContent: 'space-between' }, attrBar('Top Speed', 97, true), attrBar('Finishing', 95, true)),
                h('div', { justifyContent: 'space-between' }, attrBar('Acceleration', 96, true), attrBar('Dribbling', 94, true)),
                h('div', { justifyContent: 'space-between' }, attrBar('Composure', 94, true), attrBar('Off. Pos.', 94, true)),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

/** Small Promo Tile: 440x280 for Chrome Web Store. */
function smallPromoTile(logoUri: string): Node {
  return h(
    'div',
    {
      width: 440,
      height: 280,
      flexDirection: 'column',
      justifyContent: 'space-between',
      backgroundColor: C.darkBg,
      padding: 22,
      fontFamily: 'Inter',
      border: `1px solid ${C.darkRule}`,
    },
    h(
      'div',
      { width: '100%', justifyContent: 'space-between', alignItems: 'center' },
      h(
        'div',
        { alignItems: 'center', gap: 10 },
        img(logoUri, 30),
        h('div', { fontFamily: 'Playfair Display', fontSize: 21, fontWeight: 700, color: C.cream }, 'Futbolpedia'),
      ),
      h(
        'div',
        {
          padding: '3px 9px',
          backgroundColor: C.emeraldSoft,
          border: `1px solid ${C.emeraldLight}`,
          color: C.emeraldLight,
          fontSize: 11,
          fontWeight: 600,
        },
        'SIDE PANEL',
      ),
    ),
    h(
      'div',
      { flexDirection: 'column', gap: 6 },
      h(
        'div',
        { fontFamily: 'Playfair Display', fontSize: 23, fontWeight: 700, color: C.darkInk, lineHeight: 1.18 },
        'All-era football scouting dossiers on any webpage',
      ),
      h(
        'div',
        { fontSize: 12.5, color: C.darkMuted, lineHeight: 1.45 },
        'Highlight a player name and right-click to check calibrated 1–99 ratings and attributes.',
      ),
    ),
    h(
      'div',
      {
        width: '100%',
        padding: '9px 12px',
        backgroundColor: C.darkSurface,
        border: `1px solid ${C.darkRule}`,
        justifyContent: 'space-between',
        alignItems: 'center',
      },
      h(
        'div',
        { flexDirection: 'column' },
        h('div', { fontFamily: 'Playfair Display', fontSize: 15, fontWeight: 700, color: C.darkInk }, 'Scout Desk'),
        h('div', { fontSize: 11, color: C.darkMuted }, 'Current Form · Prime · Era · Season'),
      ),
      h('div', { fontFamily: 'JetBrains Mono', fontSize: 20, fontWeight: 500, color: C.emeraldLight }, '90+'),
    ),
  );
}

async function renderPng(tree: Node, width: number, height: number, fonts: Parameters<typeof satori>[1]['fonts']): Promise<Buffer> {
  const svg = await satori(tree as unknown as Parameters<typeof satori>[0], { width, height, fonts });
  const resvg = new Resvg(svg, { fitTo: { mode: 'width', value: width } });
  const png = Buffer.from(resvg.render().asPng());
  resvg.free();
  return png;
}

async function main() {
  await initWasm(readFileSync(require.resolve('@resvg/resvg-wasm/index_bg.wasm')));
  const fonts = loadFonts();
  const logoUri = iconDataUri();

  const outDir = path.join(process.cwd(), 'extension/store-assets');
  mkdirSync(outDir, { recursive: true });

  const jobs: { file: string; width: number; height: number; tree: Node }[] = [
    { file: 'screenshot-1-dossier.png', width: 1280, height: 800, tree: screenshot1(logoUri) },
    { file: 'screenshot-2-context-menu.png', width: 1280, height: 800, tree: screenshot2(logoUri) },
    { file: 'screenshot-3-editions-dark.png', width: 1280, height: 800, tree: screenshot3(logoUri) },
    { file: 'promo-small-440x280.png', width: 440, height: 280, tree: smallPromoTile(logoUri) },
  ];

  for (const job of jobs) {
    const png = await renderPng(job.tree, job.width, job.height, fonts);
    const outPath = path.join(outDir, job.file);
    writeFileSync(outPath, png);
    console.log(`Generated extension/store-assets/${job.file} (${job.width}x${job.height}, ${png.length} bytes)`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
