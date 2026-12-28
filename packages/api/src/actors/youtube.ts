import { z } from 'zod/v4';
import { IceCrawlError } from '@icecrawl/core';
import { eachInput, isBlock, layoutChanged, parseJson, readRaw } from './read';
import type { Actor, ActorContext } from './types';

type Obj = Record<string, unknown>;

const VIDEO = /(?:youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/)|youtu\.be\/)([\w-]{11})/;
const CHANNEL = /youtube\.com\/(@[^/?#]+|(?:channel|c|user)\/[^/?#]+)/;

const input = z
  .object({
    urls: z.array(z.url({ protocol: /^https?$/ }).refine((u) => VIDEO.test(u) || CHANNEL.test(u), 'must be a YouTube channel or video address')).max(200).default([]).describe('Channels (https://www.youtube.com/@name) or videos.'),
    queries: z.array(z.string().trim().min(2).max(200)).max(50).default([]).describe('Finds videos about a topic through web search.'),
    maxPerInput: z.number().int().min(1).max(30).default(30).describe('Videos per channel or query. A channel shows its latest 30.'),
    details: z.boolean().default(false).describe('Open every video of a channel for exact views, likes, date and description.'),
  })
  .strict()
  .refine((i) => i.urls.length + i.queries.length > 0, 'give at least one url or query');

/** Every value stored under a key, anywhere in YouTube's nested page data. */
function findAll(node: unknown, key: string, out: Obj[] = []): Obj[] {
  if (!node || typeof node !== 'object') return out;
  const hit = (node as Obj)[key];
  if (hit && typeof hit === 'object') out.push(hit as Obj);
  for (const v of Object.values(node)) findAll(v, key, out);
  return out;
}

function pageData(html: string, name: string, url: string): Obj {
  const json = new RegExp(`${name}\\s*=\\s*(\\{.*?\\});(?:</script>|var )`, 's').exec(html)?.[1];
  if (!json) throw layoutChanged('YouTube');
  return parseJson(json, url);
}

async function readVideo(ctx: ActorContext, id: string): Promise<Obj> {
  const url = `https://www.youtube.com/watch?v=${id}`;
  const p = pageData(await readRaw(ctx, `${url}&hl=en`), 'ytInitialPlayerResponse', url);
  const v = p.videoDetails as Obj | undefined;
  if (!v) throw new IceCrawlError('NOT_FOUND', `The video ${id} cannot be read: ${String((p.playabilityStatus as Obj | undefined)?.reason ?? 'no details')}`);
  const more = findAll(p, 'playerMicroformatRenderer')[0] ?? {};
  const n = (x: unknown) => (x === undefined ? undefined : Number(x));
  return { title: v.title, url, channel: v.author, channelId: v.channelId, views: n(v.viewCount), likes: n(more.likeCount), publishedAt: more.publishDate, durationSeconds: n(v.lengthSeconds), category: more.category, description: v.shortDescription, keywords: v.keywords };
}

async function readChannel(ctx: ActorContext, path: string): Promise<Array<{ id: string; row: Obj }>> {
  const url = `https://www.youtube.com/${path}/videos?hl=en`;
  const data = pageData(await readRaw(ctx, url), 'ytInitialData', url);
  const channel = findAll(data, 'channelMetadataRenderer')[0];
  if (!channel) throw layoutChanged('YouTube');
  const videos = findAll(data, 'lockupViewModel').filter((l) => typeof l.contentId === 'string' && l.contentId.length === 11);
  if (videos.length === 0 && !/has no videos|have any (content|videos)/i.test(JSON.stringify(data))) throw layoutChanged('YouTube');
  return videos
    .map((l) => {
      const labels = findAll(l.metadata, 'contentMetadataViewModel')
        .flatMap((m) => (m.metadataRows as Obj[] | undefined) ?? [])
        .flatMap((r) => (r.metadataParts as Obj[] | undefined) ?? [])
        .map((p) => String(p.accessibilityLabel ?? (p.text as Obj | undefined)?.content ?? ''));
      const badge = findAll(l.contentImage, 'thumbnailBadgeViewModel').map((b) => String(b.text ?? ''));
      return {
        id: l.contentId as string,
        row: {
          title: (findAll(l.metadata, 'title')[0] ?? {}).content,
          url: `https://www.youtube.com/watch?v=${String(l.contentId)}`,
          channel: channel.title,
          channelId: channel.externalId,
          viewsText: labels.find((t) => /\bviews?$/i.test(t)),
          publishedText: labels.find((t) => /\bago$/i.test(t)),
          duration: badge.find((t) => /^[\d:]+$/.test(t)),
        },
      };
    });
}

export const youtubeActor: Actor<typeof input> = {
  name: 'youtube',
  title: 'YouTube videos',
  description: "Lists a channel's latest videos and reads videos: title, channel, views, likes, date, length, description and keywords. Topics are searched through web search. Comments and transcripts are not collected.",
  input,
  maxItems: (i) => (i.urls.length + i.queries.length) * i.maxPerInput,
  async run(ctx, i) {
    if (i.queries.length > 0 && !ctx.deps.search) throw new IceCrawlError('SEARCH_NOT_CONFIGURED', 'queries need web search. Set ICECRAWL_SEARXNG_URL (see the README), or give urls instead.');
    const queries = new Set(i.queries);
    let unreadable = 0;
    // one private or removed video must not cost the rest of its channel or query
    const pushVideo = async (id: string, fallback?: Obj) => {
      try {
        await ctx.push(id, await readVideo(ctx, id));
      } catch (err) {
        if (!(err instanceof IceCrawlError)) throw err;
        unreadable++;
        if (fallback) await ctx.push(id, fallback);
        if (isBlock(err)) throw err;
      }
    };
    const summary = await eachInput(ctx, [...i.urls, ...i.queries], async (entry) => {
      if (queries.has(entry)) {
        const r = await ctx.deps.search!.search({ query: entry, limit: 50, sources: ['web'], categories: [], includeDomains: ['youtube.com'], timeoutMs: 30_000 });
        const ids = [...new Set(r.web.map((h) => VIDEO.exec(h.url)?.[1]).filter((id) => id !== undefined))].slice(0, i.maxPerInput);
        if (ids.length === 0) throw new IceCrawlError('EXTRACTION_FAILED', `web search found no videos. ${r.warnings.join(' ')}`.trim());
        for (const id of ids) if (await ctx.active()) await pushVideo(id);
        return;
      }
      const video = VIDEO.exec(entry)?.[1];
      if (video) return void (await ctx.push(video, await readVideo(ctx, video)));
      for (const { id, row } of (await readChannel(ctx, CHANNEL.exec(entry)![1])).slice(0, i.maxPerInput)) {
        if (!(await ctx.active())) return;
        if (i.details) await pushVideo(id, row);
        else await ctx.push(id, row);
      }
    });
    return { ...summary, stats: { ...summary.stats, videosUnreadable: unreadable } };
  },
};
