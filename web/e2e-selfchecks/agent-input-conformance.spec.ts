// e2e-selfchecks/agent-input-conformance.spec.ts
//
// Conventional Playwright spec for the input paths that legitimately stay
// real-input-only: hotkeys (tool switching, undo/redo), editable-target
// native text behavior (the dispatcher must not fire app hotkeys there),
// select-tool hit-testing through real clicks, and pointer-session
// conformance for a real brush stroke (session shape mid-stroke, no
// revision/history advance until the pointer commits, painted raster
// afterwards).
//
// Everything else stays semantic: setup and assertions go through the
// bridge's `dispatch()`/`snapshot()` via the prescribed in-page dynamic
// import; real keyboard/pointer input only exercises the input paths
// themselves. `project-new` isolates the document so hit-testing targets
// are deterministic.

import { expect, test } from '@playwright/test'

test.describe('agent bridge real-input conformance', () => {
  test('real keyboard: tool hotkeys, undo/redo, and editable-target native behavior', async ({
    page,
  }) => {
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    const setup = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      await bridge.dispatch({ type: 'project-new' })
      const created = await bridge.dispatch({
        type: 'sprite-create-empty',
        x: 100,
        y: 100,
        width: 256,
        height: 256,
      })
      if (created.status !== 'applied') throw new Error('sprite-create-empty failed')
      const spriteId = (created.affectedSpriteIds ?? [])[0] as string
      return { spriteId, revision: journal.documentRevision() }
    })
    expect(setup.spriteId, 'the setup sprite was created').toBeTruthy()

    // -- real undo/redo hotkeys ------------------------------------------------

    await page.keyboard.press('ControlOrMeta+z')
    expect(
      await page.evaluate(async (id) => {
        const doc = (
          (await import(
            ['/src', 'composables', 'useDocumentStore.ts'].join('/')
          )) as typeof import('@/composables/useDocumentStore')
        ).useDocumentStore()
        return doc.sprites.value.some((o) => String(o.id) === id)
      }, setup.spriteId),
      'the real undo hotkey removed the created sprite',
    ).toBe(false)

    await page.keyboard.press('ControlOrMeta+Shift+z')
    expect(
      await page.evaluate(async (id) => {
        const doc = (
          (await import(
            ['/src', 'composables', 'useDocumentStore.ts'].join('/')
          )) as typeof import('@/composables/useDocumentStore')
        ).useDocumentStore()
        return doc.sprites.value.some((o) => String(o.id) === id)
      }, setup.spriteId),
      'the real redo hotkey restored the created sprite',
    ).toBe(true)

    // -- real tool hotkeys -----------------------------------------------------

    expect(
      await page.evaluate(async () => {
        const bridge = (await import(
          ['/src', 'application', 'agentBridge.ts'].join('/')
        )) as typeof import('@/application/agentBridge')
        return bridge.snapshot().activeTool
      }),
      'the empty sprite tool is active by default before the hotkey',
    ).toBe('empty-sprite')

    await page.keyboard.press('b')
    expect(
      await page.evaluate(async () => {
        const bridge = (await import(
          ['/src', 'application', 'agentBridge.ts'].join('/')
        )) as typeof import('@/application/agentBridge')
        return bridge.snapshot().activeTool
      }),
      'the b hotkey switched to the brush tool',
    ).toBe('brush')

    await page.keyboard.press('s')
    expect(
      await page.evaluate(async () => {
        const bridge = (await import(
          ['/src', 'application', 'agentBridge.ts'].join('/')
        )) as typeof import('@/application/agentBridge')
        return bridge.snapshot().activeTool
      }),
      'the s hotkey switched back to the select tool',
    ).toBe('select')

    // -- editable target: native text undo, no app hotkey ----------------------

    await page.evaluate(async (id) => {
      const bridge = (await import(
        ['/src', 'application', 'agentBridge.ts'].join('/')
      )) as typeof import('@/application/agentBridge')
      // The creation already selected the sprite — clear first so the set is
      // a real transition, then select through dispatch.
      await bridge.dispatch({ type: 'selection-set', spriteIds: [] })
      const applied = await bridge.dispatch({ type: 'selection-set', spriteIds: [id] })
      if (applied.status !== 'applied') throw new Error(`selection-set failed: ${applied.status}`)
    }, setup.spriteId)

    // The Generation Panel belongs to the Generate tool.
    await page.keyboard.press('g')
    const prompt = page.locator('[data-generation-prompt="true"]')
    await prompt.click()
    await prompt.fill('')
    await page.keyboard.type('hello')
    await expect(prompt, 'the textarea received the real keystrokes').toHaveValue('hello')

    const revisionBeforeUndo = await page.evaluate(async () => {
      const journal = (await import(
        ['/src', 'application', 'journal.ts'].join('/')
      )) as typeof import('@/application/journal')
      return journal.documentRevision()
    })
    await page.keyboard.press('ControlOrMeta+z')
    // Chromium may split a typed string into several undo items — undo until
    // the textarea is empty (the point is native undo, not the step count).
    for (let presses = 1; presses <= 6; presses++) {
      const value = await prompt.inputValue()
      if (value === '') break
      await page.keyboard.press('ControlOrMeta+z')
    }
    await expect(prompt, 'native text undo reverted the typed text').toHaveValue('')
    expect(
      await page.evaluate(async () => {
        const journal = (await import(
          ['/src', 'application', 'journal.ts'].join('/')
        )) as typeof import('@/application/journal')
        return journal.documentRevision()
      }),
      'the app undo hotkey did not fire in the editable target (revision unchanged)',
    ).toBe(revisionBeforeUndo)
  })

  test('real pointer: select hit-testing and brush pointer-session conformance', async ({
    page,
  }) => {
    await page.goto('/')
    await page.waitForSelector('.layer-stage canvas')

    const spriteId = await page.evaluate(async (): Promise<string> => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      await bridge.dispatch({ type: 'project-new' })
      await bridge.dispatch({ type: 'viewport-pan-zoom', panX: 0, panY: 0, zoom: 1 })
      const created = await bridge.dispatch({
        type: 'sprite-create-empty',
        x: 700,
        y: 150,
        width: 256,
        height: 256,
      })
      if (created.status !== 'applied') throw new Error('sprite-create-empty failed')
      return (created.affectedSpriteIds ?? [])[0] as string
    })

    /** Map a world point to viewport client coordinates via the live stage. */
    const toClient = async (worldX: number, worldY: number): Promise<{ x: number; y: number }> =>
      page.evaluate(
        async (world) => {
          const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
          const stageBridge = (await import(
            specifier('composables', 'useStageBridge.ts')
          )) as typeof import('@/composables/useStageBridge')
          const doc = (await import(
            specifier('composables', 'useDocumentStore.ts')
          )) as typeof import('@/composables/useDocumentStore')
          const stage = stageBridge.useStageBridge().activeStage()
          if (!stage) throw new Error('no registered stage')
          const rect = stage.container().getBoundingClientRect()
          const { panX, panY, zoom } = doc.useDocumentStore().canvasSettings.value
          return {
            x: rect.left + panX + world.x * zoom,
            y: rect.top + panY + world.y * zoom,
          }
        },
        { x: worldX, y: worldY },
      )

    // -- select tool hit-testing -------------------------------------------------

    await page.keyboard.press('s')
    await page.evaluate(async () => {
      const bridge = (await import(
        ['/src', 'application', 'agentBridge.ts'].join('/')
      )) as typeof import('@/application/agentBridge')
      const applied = await bridge.dispatch({ type: 'selection-set', spriteIds: [] })
      if (applied.status !== 'applied') throw new Error('selection-set failed')
    })

    const spriteCenter = await toClient(828, 278)
    const emptySpot = await toClient(700, 700)

    await page.mouse.click(emptySpot.x, emptySpot.y)
    expect(
      await page.evaluate(async () => {
        const bridge = (await import(
          ['/src', 'application', 'agentBridge.ts'].join('/')
        )) as typeof import('@/application/agentBridge')
        return bridge.snapshot().selection
      }),
      'a real click on empty space clears the selection (marquee click)',
    ).toEqual([])

    await page.mouse.click(spriteCenter.x, spriteCenter.y)
    expect(
      await page.evaluate(async () => {
        const bridge = (await import(
          ['/src', 'application', 'agentBridge.ts'].join('/')
        )) as typeof import('@/application/agentBridge')
        return bridge.snapshot().selection
      }),
      'a real click on the sprite hit-tests and selects it',
    ).toEqual([spriteId])

    // -- brush pointer-session conformance ---------------------------------------

    await page.keyboard.press('b')
    await page.evaluate(async () => {
      const bridge = (await import(
        ['/src', 'application', 'agentBridge.ts'].join('/')
      )) as typeof import('@/application/agentBridge')
      const applied = await bridge.dispatch({ type: 'selection-set', spriteIds: [] })
      if (applied.status !== 'applied') throw new Error('selection-set failed')
    })

    const beforeStroke = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const stack = (await import(
        specifier('composables', 'useCommandStack.ts')
      )) as typeof import('@/composables/useCommandStack')
      return {
        revision: journal.documentRevision(),
        history: stack.useCommandStack().stack.value.undoable.length,
      }
    })

    await page.mouse.move(spriteCenter.x, spriteCenter.y)
    await page.mouse.down()
    await page.mouse.move(spriteCenter.x + 6, spriteCenter.y + 2, { steps: 3 })
    await page.mouse.move(spriteCenter.x + 10, spriteCenter.y + 4, { steps: 3 })

    const midStroke = await page.evaluate(async () => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const session = (await import(
        specifier('composables', 'useSessionState.ts')
      )) as typeof import('@/composables/useSessionState')
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const bridge = (await import(
        specifier('application', 'agentBridge.ts')
      )) as typeof import('@/application/agentBridge')
      const engine = (await import(
        specifier('composables', 'useBrushEngine.ts')
      )) as typeof import('@/composables/useBrushEngine')
      const dispatch = (await import(
        specifier('composables', 'useToolDispatch.ts')
      )) as typeof import('@/composables/useToolDispatch')
      const brush = engine.useBrushEngine()
      return {
        activeTool: bridge.snapshot().activeTool,
        // In-flight paint strokes are engine/dispatcher state, not journal
        // session metadata: `pointerSession` only carries modifier gestures.
        pointerSession: session.useSessionState().pointerSession.value?.kind ?? null,
        engineActive: brush.isActive,
        engineTarget: brush.target ? String(brush.target.spriteId) : null,
        dispatcherActive: dispatch.useToolDispatch().hasActiveSession(),
        revision: journal.documentRevision(),
      }
    })
    expect(midStroke.activeTool, 'the brush tool is active mid-stroke').toBe('brush')
    expect(midStroke.dispatcherActive, 'the dispatcher holds the stroke session mid-stroke').toBe(
      true,
    )
    expect(midStroke.engineActive, 'the brush engine is mid-stroke').toBe(true)
    expect(midStroke.engineTarget, 'the stroke session targets the sprite under the pointer').toBe(
      spriteId,
    )
    expect(
      midStroke.pointerSession,
      'in-flight paint strokes are not journal session metadata',
    ).toBeNull()
    expect(
      midStroke.revision,
      'in-flight pointer previews never advance the committed revision',
    ).toBe(beforeStroke.revision)

    await page.mouse.up()

    const afterStroke = await page.evaluate(async (id) => {
      const specifier = (...parts: string[]): string => `/src/${parts.join('/')}`
      const journal = (await import(
        specifier('application', 'journal.ts')
      )) as typeof import('@/application/journal')
      const stack = (await import(
        specifier('composables', 'useCommandStack.ts')
      )) as typeof import('@/composables/useCommandStack')
      const doc = (await import(
        specifier('composables', 'useDocumentStore.ts')
      )) as typeof import('@/composables/useDocumentStore')
      const engine = (await import(
        specifier('composables', 'useBrushEngine.ts')
      )) as typeof import('@/composables/useBrushEngine')
      const dispatch = (await import(
        specifier('composables', 'useToolDispatch.ts')
      )) as typeof import('@/composables/useToolDispatch')
      const sprite = doc.useDocumentStore().sprites.value.find((o) => String(o.id) === id)
      if (!sprite) throw new Error('the stroke target vanished')
      // The first dab landed at the stroke start: local raster point of
      // world (828, 278) inside the (700, 150) sprite whose 256-unit world
      // rect maps onto a 1024-pixel raster (0.25× scale).
      const dab = sprite.content.ctx.getImageData(512, 512, 1, 1).data
      return {
        dispatcherActive: dispatch.useToolDispatch().hasActiveSession(),
        engineActive: engine.useBrushEngine().isActive,
        revision: journal.documentRevision(),
        history: stack.useCommandStack().stack.value.undoable.length,
        dabAlpha: dab[3] ?? 0,
      }
    }, spriteId)
    expect(
      afterStroke.dispatcherActive,
      'the dispatcher released the stroke session at pointerup',
    ).toBe(false)
    expect(afterStroke.engineActive, 'the brush engine ended the stroke at pointerup').toBe(false)
    expect(afterStroke.revision, 'the committed stroke advanced the revision exactly once').toBe(
      beforeStroke.revision + 1,
    )
    expect(afterStroke.history, 'the committed stroke pushed exactly one command').toBe(
      beforeStroke.history + 1,
    )
    expect(
      afterStroke.dabAlpha,
      'the stroke painted the sprite content at the first dab',
    ).toBeGreaterThan(0)
  })
})
