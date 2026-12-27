// tools/registry.ts
//
// Central tool registry. The dispatcher and any other consumer (e.g. a
// future keyboard shortcut surface) look up the active tool here.

import type { Tool, ToolId } from '@/types/tool'
import { selectTool } from './select-tool'
import { brushTool } from './brush-tool'
import { cropTool } from './crop-tool'
import { emptySpriteTool } from './empty-sprite-tool'
import { entityMaskTool } from './entity-mask-tool'
import { turn3dTool } from './turn-3d-tool'
import { liquifyTool } from './liquify-tool'
import { generateTool } from './generate-tool'
import { textTool } from './text-tool'

export const toolRegistry: Record<ToolId, Tool> = {
  select: selectTool,
  brush: brushTool,
  'empty-sprite': emptySpriteTool,
  crop: cropTool,
  'entity-mask': entityMaskTool,
  'turn-3d': turn3dTool,
  liquify: liquifyTool,
  generate: generateTool,
  text: textTool,
}
