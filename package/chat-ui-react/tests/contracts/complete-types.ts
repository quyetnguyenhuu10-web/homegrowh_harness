import type * as Legacy from '../../src/presentation/chat_container/types.js';
import type * as Contract from '../../src/presentation/chat_container/types.contract.js';
import type { IconName } from '../../src/presentation/icons.contract.js';
import type { lucideIconNodes } from '../../src/presentation/icons.shared_leaf.js';
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;
export type Preserved = [
  Assert<Equal<IconName, keyof typeof lucideIconNodes>>,
  Assert<Equal<Legacy.ChatComposerOption, Contract.ChatComposerOption>>,
  Assert<Equal<Legacy.ChatComposerSelectItem, Contract.ChatComposerSelectItem>>,
  Assert<Equal<Legacy.ChatComposerItem, Contract.ChatComposerItem>>,
  Assert<Equal<Legacy.ChatComposerAddItem, Contract.ChatComposerAddItem>>,
  Assert<Equal<Legacy.ChatContainerOptions, Contract.ChatContainerOptions>>,
];
// @ts-expect-error Unknown icons must stay rejected.
const unknownIcon: IconName = 'not-a-vendored-icon';
// @ts-expect-error Add-menu icon remains mandatory.
const missingIcon: Contract.ChatComposerAddItem = { id: 'x', label: 'x' };
export { unknownIcon, missingIcon };
