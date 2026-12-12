// Read-only mirrors of the current native system prompts; the unit test checks
// byte-for-byte parity. No UI prompt is submitted or required.
export const promptPreview = {
  "master": "The first image is a three-view reference and the second is the same pet's front view. Create exactly one standing full-body realistic desktop pet, preserve face, species, markings and proportions. No text, floor, shadow, decor or props. Transparent RGBA PNG, with padding on all sides.",
  "idle": "Use this exact confirmed pet as identity. One natural standing idle pose. Keep shape and markings, no shadows or floor. Full body, transparent RGBA PNG with padding.",
  "walk": "Use this exact confirmed pet as identity. Produce a transparent RGBA PNG sprite sheet of exactly two equal columns, one full-body side-facing pose centered in each half with clear padding. Alternate the raised paws for a loop; same scale and left-facing direction. No grid, caption, floor, shadow, or other objects.",
  "petted": "Use this exact confirmed pet as identity. One full-body pose when petted on the head, with visibly relaxed closed eyes. Transparent RGBA PNG with padding, no floor or shadow.",
  "lifted": "Use this exact confirmed pet as identity. One full-body pose while gently held up, paws dangling, no hands drawn and no floor or shadow. Transparent RGBA PNG with padding."
} as const;
