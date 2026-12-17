export const ROOM_THEMES = [
  { id: 'royal-lounge', label: 'Royal Lounge' },
  { id: 'midnight-studio', label: 'Midnight Studio' },
  { id: 'desert-night', label: 'Desert Night' },
  { id: 'violet-city', label: 'Violet City' },
] as const;

export type RoomThemeId = (typeof ROOM_THEMES)[number]['id'];

export function isRoomThemeId(value: string): value is RoomThemeId {
  return ROOM_THEMES.some((theme) => theme.id === value);
}
