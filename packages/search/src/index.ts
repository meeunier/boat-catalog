export {
  createVesselCatalog, DEFAULT_LIMIT, MAX_LIMIT, resolveSearchOptions, SEARCH_MODES,
  type DimensionSelection, type FamilySuggestion, type MakeSuggestion, type ModelSuggestion,
  type ResolvedDimensions, type ResolvedId, type ResolveStatus, type SearchAllOptions, type SearchMode,
  type SearchModelsOptions, type SearchPresentationOptions, type VariantSearchMode, type VariantSummary,
  type VesselCatalog,
} from './catalog.js';
export {
  applyCatalogDimensions, DEFAULT_PREFILL_FIELDS, DIMENSION_GROUPS, overlayDimensions, overridesGroup, overridesMeasurement, resolveWithoutVariant, sameGroupMeasurement,
  variantDependentGroups, type FieldSource, type FieldState, type FieldStates,
} from './dimensions.js';
export { decodeHin, type DecodeHinOptions, type HinDecodeResult, type HinMakeMatch } from './hin.js';
export { fuzzyDistance } from './fuzzy.js';
export { exactTrimFlags, type GroupMemberNames } from './groups.js';
export { bestMatch, MatchTier, prepare, scoreText, type BestMatch, type PreparedText } from './match.js';
export { isYearToken, MAKE_NICKNAMES, queryGroups, readQuery, type QueryGroup, type QueryReading } from './listing.js';
export { compactKey, foldText, naturalCompare, normalizeText, slugify, tokenize } from './normalize.js';
export { intrinsicProminence, makeWeight, MAX_PROMINENCE_BONUS, modelProminence, prominenceBonus } from './prominence.js';
export type {
  CatalogSnapshotV1, IdRedirect, RedirectEntity, SnapshotDimensions, SnapshotMake, SnapshotModel, SnapshotVariant,
} from '@boat-catalog/schema';
