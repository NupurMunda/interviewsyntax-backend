// Anonymous traffic data points for the usage dashboard (Cloudflare Analytics Engine).
//
// Every point has the same column layout, so one dataset answers every dashboard question:
//   blob1  event: 'request' (every call that reaches the server) or 'track' (a usage ping from the browser)
//   blob2  request: route pattern, e.g. /v1/companies/:slug   | track: kind (view, query, error)
//   blob3  request: HTTP method                                | track: page
//   blob4  track: company slug
//   blob5  track: category (dsa, hld, ai, behavioral)
//   blob6  track: daily visitor hash (never an address)
// Two more kinds, also anonymous: 'auth' (blob2 = a sign-in funnel step: start, complete, new, cancelled, failed) and 'bot'
// (a usage ping that looked automated; counted, never attributed to a visitor).
//   double1  HTTP status (for a track error: the status the browser saw, otherwise 0)
//   double2  request: milliseconds
// No IP, key, query text or other personal data is ever written.

export interface TrafficPoint {
  indexes: [string];
  blobs: string[];
  doubles: number[];
}

export interface TrafficSink {
  write(point: TrafficPoint): void;
}

export interface AnalyticsBinding {
  writeDataPoint(point: TrafficPoint): void;
}

// A failure to record traffic must never affect the response.
export function analyticsSink(binding: AnalyticsBinding): TrafficSink {
  return {
    write(point) {
      try {
        binding.writeDataPoint(point);
      } catch (error) {
        console.error('traffic point not written', error);
      }
    },
  };
}

export const requestPoint = (route: string, method: string, status: number, ms: number): TrafficPoint => ({
  indexes: [route.slice(0, 90)],
  blobs: ['request', route, method, '', '', ''],
  doubles: [status, ms],
});

export interface TrackFields {
  kind: string;
  page?: string;
  company?: string;
  category?: string;
  status?: number;
}

export const trackPoint = (event: TrackFields, visitor: string): TrafficPoint => ({
  indexes: [event.kind],
  blobs: ['track', event.kind, event.page ?? '', event.company ?? '', event.category ?? '', visitor],
  doubles: [event.status ?? 0, 0],
});

// Sign-in funnel steps. No identity, no address: only that a step happened.
export type AuthStep = 'start' | 'complete' | 'new' | 'cancelled' | 'failed';
export const authPoint = (step: AuthStep): TrafficPoint => ({ indexes: ['auth'], blobs: ['auth', step, '', '', '', ''], doubles: [0, 0] });
export const botPoint = (): TrafficPoint => ({ indexes: ['bot'], blobs: ['bot', 'ping', '', '', '', ''], doubles: [0, 0] });

// Usage pings come from people's browsers; these are the user agents of programs that merely fetch pages. Matching is a
// best effort (a bot can lie), so the dashboard says "bots filtered where recognised", never "no bots".
const BOT = /bot|crawl|spider|slurp|scrap|headless|phantom|lighthouse|pagespeed|gtmetrix|monitor|uptime|pingdom|preview|fetch|curl|wget|python|axios|node|undici|go-http|java\/|okhttp|libwww|httpclient|facebookexternalhit|embedly|whatsapp|telegram|discord|slack/i;
export const looksAutomated = (userAgent: string | undefined) => userAgent !== undefined && userAgent.trim() !== '' && BOT.test(userAgent);
