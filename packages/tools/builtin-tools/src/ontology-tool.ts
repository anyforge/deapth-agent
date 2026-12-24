/**
 * The `ontology` tool: read/write and inference over the ontology / knowledge graph (entities / relations / events / graph search / inference).
 * Backed by @deapth/memory's OntologyStore (entities/relations/events, stored at ~/.deapth/memories/ontology/ontology.jsonl (archive/ for archiving)).
 */

import type { MemoryService } from '@deapth/memory'
import type { ToolDefinition } from '@deapth/tools'

type OntAction =
  | 'graph'
  | 'add_entity'
  | 'update_entity'
  | 'delete_entity'
  | 'get_entity'
  | 'search_entity'
  | 'add_relation'
  | 'remove_relation'
  | 'add_event'
  | 'remove_event'
  | 'query_events'
  | 'query'
  | 'neighbors'
  | 'path'
  | 'infer'
  | 'timeline'
  | 'compact'
  | 'prune'

const ONTOLOGY_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: [
        'graph',
        'add_entity',
        'update_entity',
        'delete_entity',
        'get_entity',
        'search_entity',
        'add_relation',
        'remove_relation',
        'add_event',
        'remove_event',
        'query_events',
        'query',
        'neighbors',
        'path',
        'infer',
        'timeline',
        'compact',
        'prune',
      ],
      description:
        'Operation: graph=overview; add/update/delete/get/search_entity; add/remove_relation (from, predicate, to); ' +
        'add/remove_event; query_events; query=relations (filters); neighbors; path (shortest path between two entities); ' +
        'infer=derived relations (inverse/symmetric/transitive/colleague/event rules); timeline=entity event timeline; compact=rewrite the append-only log into a snapshot; prune=archive & drop expired events (event_ttl_days).',
    },
    name: { type: 'string', description: 'Entity name (or id) for get/update/delete/neighbors/infer/timeline.' },
    type: { type: 'string', description: 'Entity type (person/organization/project/place/concept/event/…); or type filter for query.' },
    aliases: { type: 'array', items: { type: 'string', description: 'Alias name' }, description: 'Entity aliases (for add/update_entity).' },
    attrs: { type: 'object', additionalProperties: { type: 'string' }, description: 'String attributes (for add/update_entity).' },
    from: { type: 'string', description: 'Relation subject entity name; or path start.' },
    predicate: { type: 'string', description: 'Relation predicate, e.g. is_a/part_of/located_in/works_at/knows/owns/leads/member_of/uses/depends_on…' },
    to: { type: 'string', description: 'Relation object entity name; or path end.' },
    since: { type: 'string', description: 'Optional relation start (date/time).' },
    until: { type: 'string', description: 'Optional relation end (date/time).' },
    source: { type: 'string', description: 'Optional provenance for a relation.' },
    id: { type: 'string', description: 'Relation/event id (remove_relation/remove_event), or entity id fallback for delete_entity.' },
    title: { type: 'string', description: 'Event title (add_event) or title query.' },
    time: { type: 'string', description: 'Event time (ISO date or free text).' },
    participants: { type: 'array', items: { type: 'string', description: 'Participant entity name' }, description: 'Event participant entity names (add_event).' },
    place: { type: 'string', description: 'Event place entity name.' },
    summary: { type: 'string', description: 'Event summary.' },
    tags: { type: 'array', items: { type: 'string', description: 'Event tag' }, description: 'Event tags.' },
    tag: { type: 'string', description: 'query_events: optional keyword/tag filter.' },
    query: { type: 'string', description: 'Search text for search_entity / keyword filter for query_events.' },
    depth: { type: 'integer', description: 'Neighbor depth (capped by ontology.inference.backward_steps, default 1).' },
    include_inferred: { type: 'boolean', description: 'For query: include inferred relations (default true).', default: true },
    from_time: { type: 'string', description: 'query_events: filter events at/after this time.' },
    to_time: { type: 'string', description: 'query_events: filter events at/before this time.' },
  },
  required: ['action'],
}

function json(data: unknown): string {
  return JSON.stringify(data)
}

export function buildOntologyTool(memory: MemoryService): ToolDefinition {
  const ontology = memory.ontology
  return {
    name: 'ontology',
    description:
      'Ontology knowledge graph tool (the ontology layer of memory): maintain entities (name/aliases/type/attrs), relations (is_a/part_of/located_in/works_at/knows/owns/leads/member_of/uses/depends_on etc with inverse/symmetric/transitive semantics) and events (time/participants/place/summary). Supports retrieval (entities/relations/events), graph search (neighbors/path/query), inference (infer: inverse relation, symmetry, transitive closure, type/attr inheritance, coworkers, event co-participation) and event-entity timeline inference. Data lives in ~/.deapth/memories/ontology/ontology.jsonl (append-only log replayed on load; auto-compacted and archived to ontology/archive/ when large).',
    parameters: ONTOLOGY_SCHEMA,
    execute: async (raw: unknown) => {
      const a = (raw ?? {}) as Record<string, any>
      const action = String(a.action ?? '').trim() as OntAction
      try {
        switch (action) {
          case 'graph': {
            return json({
              entities: ontology.listEntities().length,
              relations: ontology.listRelations().length,
              events: ontology.listEvents().length,
              quota: ontology.stats(),
              entity_sample: ontology.listEntities().slice(-15).map((e) => ({ name: e.name, type: e.type })),
              recent_events: ontology.listEvents().slice(-5).map((e) => ({ title: e.title, time: e.time })),
            })
          }
          case 'add_entity':
          case 'update_entity': {
            const input = {
              name: String(a.name ?? ''),
              ...(a.type ? { type: String(a.type) } : {}),
              ...(Array.isArray(a.aliases) ? { aliases: a.aliases.map(String) } : {}),
              ...(a.attrs && typeof a.attrs === 'object' ? { attrs: a.attrs as Record<string, string> } : {}),
            }
            const res =
              action === 'add_entity'
                ? await ontology.addEntity(input as any)
                : await ontology.updateEntity(String(a.name ?? ''), {
                    ...(a.type !== undefined ? { type: String(a.type) } : {}),
                    ...(a.aliases !== undefined ? { aliases: (a.aliases ?? []).map(String) } : {}),
                    ...(a.attrs !== undefined ? { attrs: a.attrs as Record<string, string> } : {}),
                  })
            return json(res)
          }
          case 'delete_entity': {
            return json(await ontology.deleteEntity(String(a.name ?? a.id ?? '')))
          }
          case 'get_entity': {
            const got = ontology.getEntity(String(a.name ?? ''))
            return json(got ?? { ok: false, message: `Entity '${String(a.name ?? '')}' not found.` })
          }
          case 'search_entity': {
            return json({ ok: true, entities: ontology.searchEntities(String(a.query ?? '')) })
          }
          case 'add_relation': {
            return json(
              await ontology.addRelation({
                from: String(a.from ?? ''),
                predicate: String(a.predicate ?? ''),
                to: String(a.to ?? ''),
                ...(a.since ? { since: String(a.since) } : {}),
                ...(a.until ? { until: String(a.until) } : {}),
                ...(a.source ? { source: String(a.source) } : {}),
              }),
            )
          }
          case 'remove_relation': {
            return json(
              await ontology.removeRelation({
                ...(a.id ? { id: String(a.id) } : {}),
                ...(a.from ? { from: String(a.from) } : {}),
                ...(a.predicate ? { predicate: String(a.predicate) } : {}),
                ...(a.to ? { to: String(a.to) } : {}),
              }),
            )
          }
          case 'add_event': {
            return json(
              await ontology.addEvent({
                title: String(a.title ?? ''),
                ...(a.time ? { time: String(a.time) } : {}),
                ...(Array.isArray(a.participants) ? { participants: a.participants.map(String) } : {}),
                ...(a.place ? { place: String(a.place) } : {}),
                ...(a.summary ? { summary: String(a.summary) } : {}),
                ...(Array.isArray(a.tags) ? { tags: a.tags.map(String) } : {}),
              }),
            )
          }
          case 'remove_event': {
            return json(await ontology.removeEvent(String(a.id ?? a.title ?? '')))
          }
          case 'query_events': {
            return json({
              ok: true,
              events: ontology.queryEvents({
                ...(a.name ? { entity: String(a.name) } : {}),
                ...(a.place ? { place: String(a.place) } : {}),
                ...(a.from_time ? { from: String(a.from_time) } : {}),
                ...(a.to_time ? { to: String(a.to_time) } : {}),
                ...(a.query ? { keyword: String(a.query) } : {}),
                ...(a.tag ? { tag: String(a.tag) } : {}),
              }),
            })
          }
          case 'query': {
            const rels = ontology.queryRelations({
              ...(a.name ? { entity: String(a.name) } : {}),
              ...(a.predicate ? { predicate: String(a.predicate) } : {}),
              ...(a.type ? { type: String(a.type) } : {}),
              ...(a.include_inferred === false ? { includeInferred: false } : {}),
            })
            const nameOf = (id: string) => ontology.listEntities().find((x) => x.id === id)?.name ?? id
            return json({
              ok: true,
              count: rels.length,
              relations: rels.map((r) => ({
                from: nameOf(r.from),
                predicate: r.predicate,
                to: nameOf(r.to),
                ...(r.inferred ? { inferred: true, via: r.via } : {}),
                ...(r.since ? { since: r.since } : {}),
              })),
            })
          }
          case 'neighbors': {
            const res = ontology.neighbors(String(a.name ?? ''), Number(a.depth ?? 1))
            if (!res) return json({ ok: false, message: `Entity '${String(a.name ?? '')}' not found.` })
            const nameOf = (id: string) => res.nodes.find((n) => n.id === id)?.name ?? id
            return json({
              ok: true,
              center: res.center.name,
              nodes: res.nodes.map((n) => ({ name: n.name, type: n.type })),
              edges: res.edges.map((e) => ({ from: nameOf(e.from), predicate: e.predicate, to: nameOf(e.to), ...(e.inferred ? { inferred: true } : {}) })),
            })
          }
          case 'path': {
            const res = ontology.shortestPath(String(a.from ?? ''), String(a.to ?? ''), a.depth === undefined ? undefined : Number(a.depth))
            if (!res) return json({ ok: false, message: `No path between '${String(a.from ?? '')}' and '${String(a.to ?? '')}'.` })
            return json({
              ok: true,
              path: res.path.map((n) => n.name),
              steps: res.steps.map((s) => `${s.predicate}${s.inferred ? ' (inferred)' : ''}`),
            })
          }
          case 'infer': {
            const inferred = ontology.inferRelations()
            const nameOf = (id: string) => ontology.listEntities().find((x) => x.id === id)?.name ?? id
            const filter = a.name ? ontology.resolveEntity(String(a.name))?.id : undefined
            const list = (filter ? inferred.filter((r) => r.from === filter || r.to === filter) : inferred).map((r) => ({
              from: nameOf(r.from),
              predicate: r.predicate,
              to: nameOf(r.to),
              via: r.via,
              inferred: true,
            }))
            const attrs = a.name ? ontology.inheritedAttrs(String(a.name)) : []
            return json({ ok: true, count: list.length, inferred: list.slice(0, 80), ...(attrs.length ? { inherited_attrs: attrs } : {}) })
          }
          case 'timeline': {
            const e = a.name ? ontology.resolveEntity(String(a.name)) : undefined
            const ins = ontology.eventInsights(e?.id)
            const nameOf = (id: string) => ontology.listEntities().find((x) => x.id === id)?.name ?? id
            return json({
              ok: true,
              entity: e?.name ?? null,
              timeline: ins.timeline.map((ev) => ({
                title: ev.title,
                ...(ev.time ? { time: ev.time } : {}),
                ...(ev.participants?.length ? { participants: ev.participants.map(nameOf) } : {}),
                ...(ev.place ? { place: nameOf(ev.place) } : {}),
              })),
              co_participants: ins.coParticipants,
              places: ins.places,
            })
          }
          case 'compact': {
            return json(await ontology.compact())
          }
          case 'prune': {
            return json(await ontology.pruneExpiredEvents())
          }
          default:
            return json({ ok: false, message: `Unknown action '${action}'.` })
        }
      } catch (e) {
        return json({ ok: false, error: String(e instanceof Error ? e.message : e) })
      }
    },
  }
}
