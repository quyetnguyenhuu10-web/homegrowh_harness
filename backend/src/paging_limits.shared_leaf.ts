// @shared-leaf-reason: Backend history transport and its separately-owned
// paged Session host both require one immutable 120/240 row bound.
// @shared-leaf-alternatives: Public-to-Public imports would couple a paging
// leaf with an unrelated application bootstrap; the caller cannot inject a
// constant into compile-time page bounds without changing the original API.
// The renderer keeps a type-compatible constant until an independent paging
// protocol package is extracted and both owners share its public contract.
export const PAGE_SIZE = 120
export const MAX_RENDER_ROWS = PAGE_SIZE * 2
