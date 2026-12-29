/**
 * Made-up people and a made-up owner, shaped exactly like the Index MCP tool
 * results (services/api/src/lib/mcp/mcp.tools.ts). No real members.
 */
type Json = Record<string, unknown>;

const OWNER = 'u-owner';
const WEB = 'https://index.network';
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

const people = {
  lena: { userId: 'u-lena', name: 'Lena Ortiz', avatar: null, bio: 'Data engineer. Spent six years building sensor pipelines for grid operators; now between things and curious about climate startups.', location: 'Lisbon, Portugal', statement: 'Looking for an early-stage climate team that needs someone to own their data platform.' },
  tomas: { userId: 'u-tomas', name: 'Tomás Brandt', avatar: null, bio: 'Product designer. Led design at two seed-stage B2B companies through Series A.', location: 'Berlin, Germany', statement: 'Open to a founding designer role at a company with real users already.' },
  june: { userId: 'u-june', name: 'June Okafor', avatar: null, bio: 'Runs a 400-person founder community and a monthly demo night.', location: 'Lisbon, Portugal', statement: 'Wants to meet founders building in climate to feature at the next demo night.' },
  mika: { userId: 'u-mika', name: 'Mika Halvorsen', avatar: null, bio: 'Angel investor, ex-operator in energy software.', location: 'Oslo, Norway', statement: 'Writing first cheques into climate data and grid software.' },
  noor: { userId: 'u-noor', name: 'Noor Haddad', avatar: null, bio: 'ML researcher working on weather nowcasting.', location: 'Amsterdam, Netherlands', statement: 'Looking for applied teams that need forecasting help.' },
};
type PersonKey = keyof typeof people;

const peer = (key: PersonKey) => {
  const p = people[key];
  return { userId: p.userId, name: p.name, avatar: p.avatar, url: `${WEB}/u/${p.userId}` };
};

export const opportunities: Json[] = [
  { id: 'op-lena', status: 'pending', viewerCommitted: false, peerChat: null, priorOpportunity: null, headline: 'Meet Lena about owning the data platform for your climate startup', peer: peer('lena'), createdAt: hoursAgo(3) },
  { id: 'op-tomas', status: 'pending', viewerCommitted: false, peerChat: null, priorOpportunity: null, headline: 'Coffee with Tomás on the founding designer role', peer: peer('tomas'), createdAt: hoursAgo(9) },
  { id: 'op-june', status: 'negotiating', viewerCommitted: false, peerChat: null, priorOpportunity: null, headline: 'June could feature you at the Lisbon demo night', peer: peer('june'), createdAt: hoursAgo(20) },
  { id: 'op-mika', status: 'pending', viewerCommitted: true, peerChat: { url: `${WEB}/u/u-mika/chat` }, priorOpportunity: null, headline: 'Intro to Mika, who writes first cheques into grid software', peer: peer('mika'), createdAt: hoursAgo(30) },
].map((o) => ({ ...o, url: `${WEB}/o/${o.id}`, updatedAt: o.createdAt, negotiating: o.status === 'negotiating' }));

const turns: Record<string, { own: boolean; action: string; message: string; h: number }[]> = {
  'op-june': [
    { own: true, action: 'propose', message: 'My owner is building a climate data startup in Lisbon and is looking for a technical cofounder. June runs the demo night; would a short slot make sense for an early team?', h: 19 },
    { own: false, action: 'counter', message: 'June features 4 teams a month. She prefers teams with something to show. Is there a working prototype?', h: 17 },
    { own: true, action: 'counter', message: 'Yes: a pipeline that ingests grid-operator sensor data and flags outages early, running with two pilot users.', h: 12 },
    { own: false, action: 'question', message: 'Good. The next slot is in three weeks. Would your owner present for 5 minutes and stay for questions?', h: 2 },
  ],
  'op-lena': [
    { own: false, action: 'propose', message: 'Lena has six years of grid-sensor pipelines and is looking for an early climate team to own data at.', h: 4 },
    { own: true, action: 'accept', message: 'That is close to what my owner needs in a technical cofounder. Suggesting they meet.', h: 3 },
  ],
  'op-tomas': [
    { own: true, action: 'propose', message: 'My owner is hiring a founding designer for a climate data product with two pilot users.', h: 10 },
    { own: false, action: 'accept', message: 'Tomás wants a team with real users already. Two pilots fits. Suggesting they meet.', h: 9 },
  ],
  'op-mika': [
    { own: false, action: 'propose', message: 'Mika writes first cheques into grid software and asked to meet climate data founders.', h: 31 },
    { own: true, action: 'accept', message: 'Agreed. My owner is raising a small pre-seed.', h: 30 },
  ],
};
const keyFor: Record<string, PersonKey> = { 'op-lena': 'lena', 'op-tomas': 'tomas', 'op-june': 'june', 'op-mika': 'mika' };

export function negotiation(opportunityId: string): Json | null {
  const key = keyFor[opportunityId];
  if (!key) return null;
  const p = people[key];
  const list = turns[opportunityId] ?? [];
  const open = opportunityId === 'op-june';
  return {
    id: `n-${opportunityId}`,
    opportunityId,
    intentId: 'in-cofounder',
    awaitingUserId: open ? OWNER : null,
    outcome: open ? null : 'agreed',
    settledAt: open ? null : hoursAgo(list[list.length - 1]?.h ?? 1),
    turnCount: list.length,
    createdAt: hoursAgo(list[0]?.h ?? 1),
    updatedAt: hoursAgo(list[list.length - 1]?.h ?? 1),
    introducer: null,
    url: `${WEB}/o/${opportunityId}`,
    yourTurn: open,
    counterparty: { intentId: `in-${key}`, userId: p.userId, name: p.name, avatar: p.avatar, bio: p.bio, location: p.location, statement: p.statement, url: `${WEB}/u/${p.userId}` },
    turns: list.map((t, i) => ({ turnIndex: i, seatUserId: t.own ? OWNER : p.userId, action: t.action, message: t.message, createdAt: hoursAgo(t.h) })),
  };
}

export const negotiations = ['op-june', 'op-lena', 'op-tomas', 'op-mika'].map((id) => {
  const { turns: _turns, ...view } = negotiation(id)!;
  return view;
});

export const intents: Json[] = [
  { id: 'in-cofounder', description: 'Find a technical cofounder for a climate data startup, ideally someone who has built data pipelines for energy or grid companies.', summary: 'Technical cofounder for a climate data startup', status: 'ACTIVE', waitingOpportunityCount: 2 },
  { id: 'in-designer', description: 'Hire a founding product designer who has worked at a seed-stage B2B company.', summary: 'Founding designer, seed-stage B2B', status: 'ACTIVE', waitingOpportunityCount: 1 },
  { id: 'in-lisbon', description: 'Meet people running founder communities in Lisbon.', summary: 'Founder communities in Lisbon', status: 'PAUSED', waitingOpportunityCount: 0 },
].map((i) => ({ ...i, status: i.status === 'ACTIVE' ? 'active' : 'paused', url: `${WEB}/i/${i.id}`, private: false, archived: false, archivedAt: null, createdAt: '2026-12-27T15:00:00.000Z', networks: [], sourceType: null, sourceId: null, allowedSeats: null }));

export const conversations: Json[] = [
  {
    intentId: 'in-cofounder',
    url: `${WEB}/i/in-cofounder`,
    questions: [
      { questionId: 'q-1', prompt: "June's agent asks if you'd present for 5 minutes at the Lisbon demo night in three weeks. Should I say yes?", options: ['yes, book it', 'only if it is online too', 'not this time'], allowFreeText: true, scope: 'match', matches: [{ opportunityId: 'op-june', counterparty: { id: 'u-june', name: 'June Okafor' } }] },
      { questionId: 'q-2', prompt: 'Which matters more in a cofounder right now?', options: ['data infrastructure', 'ML and forecasting', 'selling to utilities'], multiple: true, allowFreeText: true, scope: 'intent', matches: [] },
    ],
  },
];

export const profile: Json = {
  id: OWNER, url: `${WEB}/u/${OWNER}`, username: 'alexmorgan', email: 'alex@example.com', name: 'Alex Morgan',
  intro: 'Building a climate data startup that helps grid operators see outages before they happen. Previously product at an energy-software company.',
  location: null, timezone: 'Europe/Lisbon', avatar: null,
  socials: [{ label: 'linkedin', value: 'linkedin.com/in/alex-morgan-example' }],
};

export const ownerId = OWNER;
export const allPeople = people;

/** One person's pane (get_person): profile, shared networks, who you could introduce them to, every opportunity between you. */
export function person(userId: string): Json | null {
  const key = (Object.keys(people) as PersonKey[]).find((k) => people[k].userId === userId);
  if (!key) return null;
  const p = people[key];
  const pairs = opportunities.filter((o) => (o.peer as { userId: string }).userId === userId).map((o) => ({
    id: o.id, status: o.status, viewerCommitted: o.viewerCommitted, createdAt: o.createdAt,
    expiresAt: o.status === 'pending' ? new Date(Date.now() + 2 * 86_400_000).toISOString() : null,
    headline: o.headline, mainText: o.headline, personalizedSummary: `${p.name.split(' ')[0]} and you both care about climate data in Europe.`,
    introducer: key === 'june' ? { userId: 'u-mika', name: 'Mika Halvorsen', avatar: null, context: 'You two should meet before the next demo night.' } : null,
    presentationPending: false, peerChat: o.peerChat,
  }));
  if (key === 'june') pairs.push({
    id: 'op-june-old', status: 'expired', viewerCommitted: false, createdAt: hoursAgo(24 * 40), expiresAt: null,
    headline: 'June was looking for speakers on grid data', mainText: '', personalizedSummary: '', introducer: null, presentationPending: false, peerChat: null,
  });
  return {
    person: {
      userId: p.userId, name: p.name, username: key, avatar: p.avatar, intro: p.bio, location: p.location, emailVerified: true,
      url: `${WEB}/u/${p.userId}`, socials: [{ label: 'linkedin', value: `linkedin.com/in/${key}` }, { label: 'x', value: `@${key}` }, { label: 'custom', value: `${key}.example.com` }],
    },
    networks: [{ id: 'n-lisbon', title: 'Lisbon Climate', members: 1240, url: `${WEB}/lisbon-climate` }],
    help: key === 'june' ? [{
      intentId: 'in-june-speakers', intentText: 'founders building in climate for the next demo night',
      intentFull: 'Wants to meet founders building in climate to feature at the next demo night in Lisbon.',
      member: { userId: p.userId, name: p.name, avatar: null },
      candidates: [{ proposalId: 'pr-1', status: 'proposed', draft: 'June, meet Ana: she runs a grid-storage startup and would be a great demo.', contact: { id: 'ct-1', name: 'Ana Ribeiro', line: 'Founder at a grid-storage startup', detail: null, avatar: null, ghostUserId: 'u-ana' } }],
    }] : [],
    opportunities: pairs,
  };
}
