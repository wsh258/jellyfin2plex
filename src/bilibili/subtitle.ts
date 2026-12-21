import type { BiliSubtitleCue } from './types.js';

export function biliLanToPlexLang(lan: string): { language: string; languageCode: string; languageTag: string } {
  const l = (lan ?? '').trim().toLowerCase();
  if (l.startsWith('zh') || l.startsWith('ai-zh')) {
    return { language: 'Chinese', languageCode: 'zho', languageTag: 'zh' };
  }
  if (l.startsWith('en') || l.startsWith('ai-en')) {
    return { language: 'English', languageCode: 'eng', languageTag: 'en' };
  }
  if (l.startsWith('ja') || l.startsWith('ai-ja')) {
    return { language: 'Japanese', languageCode: 'jpn', languageTag: 'ja' };
  }
  if (l.startsWith('ko') || l.startsWith('ai-ko')) {
    return { language: 'Korean', languageCode: 'kor', languageTag: 'ko' };
  }
  return { language: lan || 'Unknown', languageCode: 'und', languageTag: 'und' };
}

function splitTime(sec: number): { hh: string; mm: string; ss: string; ms: string } {
  const totalMs = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return {
    hh: String(h).padStart(2, '0'),
    mm: String(m).padStart(2, '0'),
    ss: String(s).padStart(2, '0'),
    ms: String(ms).padStart(3, '0'),
  };
}

export function formatSrtTimestamp(sec: number): string {
  const { hh, mm, ss, ms } = splitTime(sec);
  return `${hh}:${mm}:${ss},${ms}`;
}

export function formatVttTimestamp(sec: number): string {
  const { hh, mm, ss, ms } = splitTime(sec);
  return `${hh}:${mm}:${ss}.${ms}`;
}

export function formatAssTimestamp(sec: number): string {
  const totalCs = Math.max(0, Math.round((Number.isFinite(sec) ? sec : 0) * 100));
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

const BILI_ASS_HEADER = `[Script Info]
Title: Bilibili subtitle
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,20,&H00FFFFFF,&H00FFFFFF,&H19333333,&H910E0807,0,0,0,0,100,100,0,0,0,1,0,2,10,10,10,1

[Events]
Format: Layer, Start, End, Style, Text
`;

export function convertBiliSubtitle(cues: BiliSubtitleCue[], format: 'srt' | 'vtt' | 'ass'): string {
  const cleaned = cues
    .map((c) => {
      const content = String(c.content ?? '').trim();
      const from = Math.max(0, Number.isFinite(c.from) ? c.from : 0);
      const rawTo = Number.isFinite(c.to) ? c.to : from + 0.5;
      const to = rawTo > from ? rawTo : from + 0.5;
      return { from, to, content };
    })
    .filter((c) => c.content.length > 0);

  if (format === 'ass') {
    const lines = cleaned.map((c) => {
      const text = c.content.replace(/\r\n?/g, '\n').replace(/\n/g, '\\N');
      return `Dialogue: 0,${formatAssTimestamp(c.from)},${formatAssTimestamp(c.to)},Default,${text}`;
    });
    return lines.length > 0 ? `${BILI_ASS_HEADER}${lines.join('\n')}\n` : BILI_ASS_HEADER;
  }

  if (format === 'vtt') {
    const blocks = cleaned.map((c) => `${formatVttTimestamp(c.from)} --> ${formatVttTimestamp(c.to)}\n${c.content}`);
    return blocks.length > 0 ? `WEBVTT\n\n${blocks.join('\n\n')}\n` : 'WEBVTT\n\n';
  }

  const blocks = cleaned.map(
    (c, idx) => `${idx + 1}\n${formatSrtTimestamp(c.from)} --> ${formatSrtTimestamp(c.to)}\n${c.content}`,
  );
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}
