import {
  createFigDocumentSession,
  figArchiveComponentUsePages,
  figCheckpointRecords,
  type FigSessionCheckpoint,
  type SavedVariant
} from '@open-pencil/fig'
import type { SceneGraph } from '@open-pencil/scene-graph'
import { keepUsedMainComponents } from '@open-pencil/scene-graph/instances'
import { cloneInstanceOverrideState } from '@open-pencil/scene-graph/instances/overrides'

import { figArchive } from '#core/kiwi/fig/session/archive/access'
import { readerSessionOptions, type FigReaderDiagnostic } from '#core/kiwi/fig/session/options'

/**
 * Per-graph reader state: the archive bytes, the live session or its checkpoint, and the
 * records that session skipped. Page population, diagnostics and recovery all read it.
 */
interface ReaderState {
  /** The archive, until every page is in the graph and nothing is left to read from it. */
  bytes?: ArrayBuffer
  checkpoint?: FigSessionCheckpoint
  session?: ReturnType<typeof createFigDocumentSession>
  /** Records skipped by sessions this recovery state has opened. */
  diagnostics: FigReaderDiagnostic[]
  /** Every page is loaded and the reader released; only the diagnostics remain. */
  complete?: true
}
const states = new WeakMap<SceneGraph, ReaderState>()
/** Stops the population worker loading this graph's pages, while one does. */
const workerStops = new WeakMap<SceneGraph, () => void>()

/**
 * Registers how to stop the population worker loading `graph`'s pages. Both readers would name
 * the layers they build alike, so a reader opened on this thread stops the worker first.
 */
export function registerReaderWorkerStop(graph: SceneGraph, stop: () => void): void {
  workerStops.set(graph, stop)
}

export function registerReaderRecovery(
  graph: SceneGraph,
  bytes: ArrayBuffer,
  checkpoint: FigSessionCheckpoint
): void {
  states.set(graph, { bytes, checkpoint, diagnostics: [] })
}

export function registerReaderSession(
  bytes: ArrayBuffer,
  session: ReturnType<typeof createFigDocumentSession>,
  diagnostics: FigReaderDiagnostic[] = []
): void {
  states.set(session.graph, { bytes, session, diagnostics })
}

/** Records skipped while opening, recovering, or exporting this graph's document. */
export function readerDiagnostics(graph: SceneGraph): readonly FigReaderDiagnostic[] {
  return states.get(graph)?.diagnostics ?? []
}

export function isReaderPagePending(graph: SceneGraph, pageId: string): boolean {
  const state = states.get(graph)
  if (!state || state.complete) return false
  const checkpoint = state.session?.checkpoint() ?? state.checkpoint
  const sourceId = checkpoint?.sources.find(([, graphId]) => graphId === pageId)?.[0]
  if (!sourceId) return false
  const session = state.session
  return session
    ? session.pages.some((page) => page.id === sourceId) && !session.loadedPageIds.has(sourceId)
    : !checkpoint.loadedPageIds.includes(sourceId)
}

/**
 * The page holding a layer of the file while that page has not loaded, so a layer named by its
 * ID, as a link to it names it, is found by loading its page. A layer's ID is its record's GUID;
 * the archive answers which page holds it, in the reader's worker when there is one.
 */
export async function pendingReaderPageOfNode(
  graph: SceneGraph,
  nodeId: string
): Promise<string | null> {
  const archive = figArchive(graph)
  if (!archive || !readerCheckpoint(graph) || states.get(graph)?.complete) return null
  const [pageGuid] = await archive.recordPages([nodeId])
  // Read again after the wait: a page load meanwhile may have changed where the record is.
  const checkpoint = readerCheckpoint(graph)
  const pageId = pageGuid && checkpoint ? figCheckpointRecords(checkpoint).get(pageGuid) : undefined
  return pageId && isReaderPagePending(graph, pageId) ? pageId : null
}

/** Where the reader stands: which records became which layers, and which pages it loaded. */
export function readerCheckpoint(graph: SceneGraph): FigSessionCheckpoint | undefined {
  const state = states.get(graph)
  return state?.session?.checkpoint() ?? state?.checkpoint
}

/** Identifies deleted main components, whose archive GUIDs remain reserved for their uses. */
export function deletedComponentGuids(
  graph: SceneGraph,
  checkpoint: FigSessionCheckpoint | undefined = readerCheckpoint(graph)
): ReadonlySet<string> {
  const deleted = new Set<string>()
  for (const [guid, rootId] of checkpoint?.componentIds ?? []) {
    const root = graph.getNode(rootId)
    if (root?.type === 'COMPONENT' && (!root.source.id || root.source.id === guid)) continue
    if (root)
      throw new Error(`Missing resumed component ${guid}: its slot is occupied by ${rootId}`)
    deleted.add(guid)
  }
  if (deleted.size === 0) return deleted
  for (const { id, source } of graph.nodes.values()) {
    const guid = deleted.has(id) ? id : source.id
    if (guid && deleted.has(guid))
      throw new Error(`Missing resumed component ${guid}: its GUID is already occupied by ${id}`)
  }
  return deleted
}

export function hasReaderSession(graph: SceneGraph): boolean {
  return states.has(graph)
}

export function populateFigPage(graph: SceneGraph, pageId: string): boolean {
  return isReaderPagePending(graph, pageId) ? recoverReaderPage(graph, pageId) : false
}

export function populateAllFigPages(graph: SceneGraph): boolean {
  let changed = false
  for (const page of graph.getPages()) {
    if (populateFigPage(graph, page.id)) changed = true
  }
  return changed
}

/**
 * Drop the session and the archive once every page is in the graph, internal ones included, which
 * the first full save loads. The session keeps every record of the file decoded, which for a
 * large design kit is gigabytes, and no page is pending. The checkpoint stays: it says which
 * record each layer came from, which saving only the changed records still reads.
 */
function releaseLoadedReader(state: ReaderState): void {
  const session = state.session
  if (!session?.pages.every((page) => session.loadedPageIds.has(page.id))) return
  state.checkpoint = session.checkpoint()
  state.session = undefined
  state.bytes = undefined
  state.complete = true
}

/**
 * Load the pages the editor never shows, such as Figma's internal canvas, into the document's own
 * graph, so a save no longer opens a second session to read them into its copy. Their layers
 * never draw and loading them is not an edit. Only a live session loads them: while a population
 * worker still fills the graph, a second session must not, and the export reads them as before.
 */
export function populateFigInternalPages(graph: SceneGraph): boolean {
  const state = states.get(graph)
  const session = state?.session
  if (!state || !session) return false
  let changed = false
  for (const page of session.pages) {
    if (!page.internalOnly || session.loadedPageIds.has(page.id)) continue
    graph.applyImportedStateDuring(() => session.loadPage(page.id))
    changed = true
  }
  releaseLoadedReader(state)
  return changed
}

/**
 * Whether a save still has pages to read from the archive, which it reads into a copy of the
 * document: a population worker still fills the graph, or a page is not loaded yet.
 */
export function hasPendingReaderPages(graph: SceneGraph): boolean {
  const state = states.get(graph)
  if (!state || state.complete) return false
  const session = state.session
  return !session || !session.pages.every((page) => session.loadedPageIds.has(page.id))
}

/**
 * Load the pages the document has not loaded into `target`, a copy of it, for an export. Returns
 * where that reader stands, which names the record each layer of the copy came from.
 */
export function populateReaderExport(
  source: SceneGraph,
  target: SceneGraph,
  pageGuids?: ReadonlySet<string>
): FigSessionCheckpoint | undefined {
  const state = states.get(source)
  if (!state || state.complete) return undefined
  const live = state.session
  // Every page is already in the graph the target was copied from.
  if (live?.pages.every((page) => live.loadedPageIds.has(page.id))) return undefined
  const checkpoint = live?.checkpoint() ?? state.checkpoint
  if (!checkpoint || !state.bytes) throw new Error('Missing reader checkpoint')
  prepareResumedLayers(target)
  const bytes = state.bytes
  const loaded = new Set(checkpoint.loadedPageIds)
  const internalPages = internalPageGuids(checkpoint, loaded, target, pageGuids)
  // The reader refuses to load an internal page with a missing dependency. Rebuild only the
  // deleted definitions those selected internal pages use, then keep them on the internal page.
  const restoreFirst = restoreFirstGuids(bytes, target, checkpoint, internalPages)
  const session = createFigDocumentSession(bytes, readerSessionOptions([...state.diagnostics]), {
    graph: target,
    checkpoint: resumeCheckpoint(checkpoint, restoreFirst)
  })
  if (restoreFirst.size > 0 && !session.loadComponents([...restoreFirst]))
    throw new Error('Missing resumed component for an internal page')
  // A whole export includes internal content too. A patch reads only the selected use pages.
  for (const page of session.pages)
    if (!pageGuids || pageGuids.has(page.id)) session.loadPage(page.id)
  keepRestoredComponents(target, session, restoreFirst)
  return session.checkpoint()
}

/** A resumed load can fill in slot metadata and overrides on preexisting layers. */
function prepareResumedLayers(target: SceneGraph): void {
  for (const node of target.nodes.values()) {
    node.source = { ...node.source, fig: { ...node.source.fig } }
    if (node.type === 'INSTANCE')
      node.instanceOverrides = cloneInstanceOverrideState(node.instanceOverrides)
  }
}

/** The pages an export selects that hold internal content and are not loaded yet. */
function internalPageGuids(
  checkpoint: FigSessionCheckpoint,
  loaded: ReadonlySet<string>,
  target: SceneGraph,
  pageGuids?: ReadonlySet<string>
): Set<string> {
  return new Set(
    checkpoint.sources.flatMap(([guid, id]) =>
      !loaded.has(guid) && (!pageGuids || pageGuids.has(guid)) && target.getNode(id)?.internalOnly
        ? [guid]
        : []
    )
  )
}

/** Deleted definitions the selected internal pages use, which the reader must rebuild first. */
function restoreFirstGuids(
  bytes: ArrayBuffer,
  target: SceneGraph,
  checkpoint: FigSessionCheckpoint,
  internalPages: ReadonlySet<string>
): Set<string> {
  const restoreFirst = new Set<string>()
  if (internalPages.size === 0) return restoreFirst
  for (const guid of deletedComponentGuids(target, checkpoint))
    if (figArchiveComponentUsePages(bytes, [guid]).some((page) => internalPages.has(page)))
      restoreFirst.add(guid)
  return restoreFirst
}

/** The checkpoint without the definitions rebuilt first, which the reader builds again. */
function resumeCheckpoint(
  checkpoint: FigSessionCheckpoint,
  restoreFirst: ReadonlySet<string>
): FigSessionCheckpoint {
  if (restoreFirst.size === 0) return checkpoint
  return {
    ...checkpoint,
    sources: checkpoint.sources.filter(([guid]) => !restoreFirst.has(guid)),
    componentIds: checkpoint.componentIds.filter(([guid]) => !restoreFirst.has(guid))
  }
}

/** Keeps a rebuilt definition only while an instance uses it, on the internal page. */
function keepRestoredComponents(
  target: SceneGraph,
  session: ReturnType<typeof createFigDocumentSession>,
  restoreFirst: ReadonlySet<string>
): void {
  if (restoreFirst.size === 0) return
  const layerIds = [...restoreFirst].flatMap((guid) => session.layerOf(guid) ?? [])
  const kept = keepUsedMainComponents(target, layerIds)
  for (const id of layerIds) if (!kept.has(id)) target.deleteNode(id)
}

export function updateReaderRecovery(graph: SceneGraph, checkpoint: FigSessionCheckpoint): void {
  const state = states.get(graph)
  if (state && !state.session) state.checkpoint = checkpoint
}

export function releaseReaderRecovery(graph: SceneGraph): void {
  states.delete(graph)
  workerStops.delete(graph)
}

/**
 * The live session on this thread, opened from the checkpoint. The worker stops loading first:
 * both readers would carry on from that checkpoint and give the layers they build the same IDs.
 */
function liveReaderSession(
  graph: SceneGraph,
  state: ReaderState
): ReturnType<typeof createFigDocumentSession> {
  workerStops.get(graph)?.()
  workerStops.delete(graph)
  if (!state.session) {
    if (!state.checkpoint || !state.bytes) throw new Error('Missing reader checkpoint')
    state.session = createFigDocumentSession(state.bytes, readerSessionOptions(state.diagnostics), {
      graph,
      checkpoint: state.checkpoint
    })
  }
  return state.session
}

export function recoverReaderPage(graph: SceneGraph, pageId: string): boolean {
  const state = states.get(graph)
  if (!state) throw new Error('No reader recovery state')
  if (state.complete) return false
  const session = liveReaderSession(graph, state)
  const page = session.pages.find((page) => session.graphPageId(page.id) === pageId)
  if (!page) throw new Error(`Unknown graph page ${pageId}`)
  const populated = !session.loadedPageIds.has(page.id)
  // The layers come from the opened file, as they do through the population worker's delta.
  graph.applyImportedStateDuring(() => session.loadPage(page.id))
  releaseLoadedReader(state)
  return populated
}

/**
 * Every variant of a component set the file holds, in saved order, when the graph lacks some: a
 * library set copied into the file keeps only the variants its instances use until another is
 * asked for. Empty when every variant is built.
 */
export function savedReaderVariants(graph: SceneGraph, setId: string): readonly SavedVariant[] {
  const state = states.get(graph)
  if (!state || state.complete) {
    return []
  }
  if (state.session) {
    return state.session.savedVariants(setId)
  }
  return state.checkpoint?.savedVariants?.find(([layerId]) => layerId === setId)?.[1] ?? []
}

/**
 * Build variants `savedReaderVariants` names, from the opened file, as a page load would.
 * Returns whether they are built: none is when one of them needs a layer the user deleted. When
 * `accept` throws once they are built, the load is undone and the error rethrown.
 */
export function loadReaderVariants(
  graph: SceneGraph,
  variantIds: readonly string[],
  accept?: () => void
): boolean {
  const state = states.get(graph)
  if (!state || state.complete) {
    return false
  }
  const session = liveReaderSession(graph, state)
  return graph.applyImportedStateDuring(() => session.loadComponents(variantIds, accept))
}

/** `loadReaderVariants` for one variant, returning its layer once built. */
export function loadReaderVariant(graph: SceneGraph, variantId: string): string | undefined {
  // Built from the file, as a page loads, outside any edit open now, such as a script's tool
  // call: undoing that edit would remove the variant while the reader still counts it built.
  if (!graph.runOutsideEdits(() => loadReaderVariants(graph, [variantId]))) {
    return undefined
  }
  return states.get(graph)?.session?.layerOf(variantId)
}
