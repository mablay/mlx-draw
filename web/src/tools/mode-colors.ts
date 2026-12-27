// tools/mode-colors.ts
//
// Mode-map colors shared by the brush cursor ring, the mask view tint
// ("modes that change what a stroke will do must be readable off the
// cursor"), and the Magic Mask overlay: neutral for the content modes (paint, erase),
// rubylith tint for mask reveal, red for the subtracting mask (hide)
// direction, green for the entity-mask include direction. The stroke
// variants carry a near-opaque alpha so a thin outline stays readable at
// any zoom; the fill variant is the translucent tint (its per-pixel
// visibility comes from the mask's own alpha, not from a higher fill
// alpha).

export const CONTENT_STROKE = 'rgba(255, 255, 255, 0.9)'
export const RUBYLITH_STROKE = 'rgba(255, 45, 85, 0.9)'
export const RUBYLITH_FILL = 'rgba(255, 45, 85, 0.45)'
export const ERASE_STROKE = 'rgba(255, 59, 48, 0.95)'
export const ENTITY_MASK_STROKE = 'rgba(70, 220, 130, 0.95)'
export const ENTITY_MASK_TINT = 'rgba(70, 220, 130, 0.45)'
// The redraw's change mask: the accent blue, "this may change".
export const CHANGE_MASK_TINT = 'rgba(47, 92, 255, 0.5)'
// The Replace area's brush ring, and an object about to be taken out of the area.
export const AREA_STROKE = 'rgba(150, 190, 255, 0.95)'
export const AREA_ERASE_TINT = 'rgba(255, 59, 48, 0.5)'
// The crop a Replace or Blend renders: the overlay blue of the marquee.
export const REPLACE_CROP_STROKE = 'rgba(79, 140, 255, 0.95)'
