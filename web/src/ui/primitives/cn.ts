// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * Joins truthy class name fragments with a single space.
 * Keeps conditional class lists readable without pulling in a dependency.
 */
export function cn(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ');
}

export default cn;
