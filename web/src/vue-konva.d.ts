// src/vue-konva.d.ts
import { DefineComponent } from 'vue'
import type Konva from 'konva'

// Helper to type the standard vue-konva "config" prop strictly
type KonvaComponent<Config> = DefineComponent<{
  config?: Config
}>

declare module 'vue' {
  export interface GlobalComponents {
    VStage: KonvaComponent<Konva.StageConfig>
    VLayer: KonvaComponent<Konva.LayerConfig>
    VGroup: KonvaComponent<Konva.GroupConfig>

    // Core Shapes
    VRect: KonvaComponent<Konva.RectConfig>
    VCircle: KonvaComponent<Konva.CircleConfig>
    VLine: KonvaComponent<Konva.LineConfig>
    VImage: KonvaComponent<Konva.ImageConfig>
    VText: KonvaComponent<Konva.TextConfig>
    VPath: KonvaComponent<Konva.PathConfig>
    VEllipse: KonvaComponent<Konva.EllipseConfig>
    VStar: KonvaComponent<Konva.StarConfig>

    // Interaction UI
    VTransformer: KonvaComponent<Konva.TransformerConfig>
  }
}
