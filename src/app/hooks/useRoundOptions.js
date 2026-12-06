'use client'

import { useMemo } from 'react';
import { useAppContext } from '@/app/context/AppContext';
import { roundOptions } from '@/app/lib/roundOptions';

// Round numbers for a round-picker dropdown, for the season being viewed.
// Starts at 0 only when that season has an Opening Round (or its fixtures
// haven't loaded yet); `count` is the picker's historical Array(count) size.
export default function useRoundOptions(count = 25) {
  const { fixtures } = useAppContext();
  return useMemo(() => roundOptions(fixtures, { count }), [fixtures, count]);
}
