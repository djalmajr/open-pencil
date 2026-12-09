import { expect } from 'bun:test'

import { recordsOf } from '#core-tests/helpers/fig/patch'

import { exportFigFile } from '@open-pencil/core/io/formats/fig'
import { initCodec, type NodeChange } from '@open-pencil/kiwi/fig/codec'
import { guidToString } from '@open-pencil/kiwi/fig/guid'
import { SceneGraph } from '@open-pencil/scene-graph'
import { expectDefined } from '@open-pencil/test-support/assert'

export type DeletedComponentScenario =
  | 'same-pending-page'
  | 'unrelated-pending-page'
  | 'same-loaded-page'
  | 'same-internal-page'

export interface DeletedComponentFixture {
  input: Uint8Array
  obsoleteGuid: string
  bodyGuid: string
  cardGuid: string
}

/** A file whose obsolete component is used from a page that may stay pending. */
export async function deletedComponentFixture(
  scenario: DeletedComponentScenario
): Promise<DeletedComponentFixture> {
  await initCodec()
  const source = new SceneGraph()
  const [cover] = source.getPages()
  const library =
    scenario === 'same-internal-page'
      ? source.createNode('CANVAS', source.rootId, {
          name: 'Internal library',
          internalOnly: true
        })
      : source.addPage('Library')
  const uses = source.addPage('Uses')
  const others = source.addPage('Other uses')
  const card = source.createNode(
    'COMPONENT',
    scenario === 'same-internal-page' ? library.id : cover.id,
    { name: 'Card' }
  )
  const obsolete = source.createNode('COMPONENT', library.id, { name: 'Obsolete' })
  source.createNode('RECTANGLE', obsolete.id, { name: 'Obsolete body' })
  source.createInstance(card.id, uses.id, { name: 'Card instance' })
  source.createInstance(obsolete.id, scenario === 'unrelated-pending-page' ? others.id : uses.id, {
    name: 'Obsolete instance'
  })
  const input = await exportFigFile(source)
  const original = recordsOf(input)
  const guidNamed = (name: string) => [...original].find(([, record]) => record.name === name)?.[0]
  const obsoleteGuid = guidNamed('Obsolete')
  const bodyGuid = guidNamed('Obsolete body')
  const cardGuid = guidNamed('Card')
  if (!obsoleteGuid || !bodyGuid || !cardGuid) throw new Error('Missing component records')
  return { input, obsoleteGuid, bodyGuid, cardGuid }
}

/** The definition stays on the internal page for pending uses; a loaded page drops it. */
export function expectDeletedComponentRecord(
  scenario: DeletedComponentScenario,
  records: Map<string, NodeChange>,
  obsoleteGuid: string,
  bodyGuid: string
): void {
  if (scenario === 'same-loaded-page') {
    // This is a hard graph delete, without another page load that recovers the definition.
    expect(records.has(obsoleteGuid)).toBe(false)
    expect(records.has(bodyGuid)).toBe(false)
    return
  }
  const kept = expectDefined(records.get(obsoleteGuid))
  const parent = expectDefined(kept.parentIndex?.guid)
  const instance = expectDefined(
    [...records.values()].find((record) => record.name === 'Obsolete instance')
  )
  expect(records.get(guidToString(parent))?.internalOnly).toBe(true)
  expect(records.get(bodyGuid)?.parentIndex?.guid).toEqual(kept.guid)
  expect(instance.symbolData?.symbolID).toEqual(kept.guid)
}
