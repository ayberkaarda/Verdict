import { AiRunSchema, CalibrationSchema, SettingSchema } from '@verdict/shared';
import type { aiRuns, calibration, settings } from '../schema.js';
import { defineMapper, fromJson, toJson } from './mapper.js';

export type AiRunRow = typeof aiRuns.$inferSelect;
export type CalibrationRow = typeof calibration.$inferSelect;
export type SettingRow = typeof settings.$inferSelect;

export const aiRunMapper = defineMapper(AiRunSchema, {
  toRow: (a): AiRunRow => ({ ...a }),
  fromRow: (r: AiRunRow) => ({ ...r }),
});

export const calibrationMapper = defineMapper(CalibrationSchema, {
  toRow: (c): CalibrationRow => ({ ...c }),
  fromRow: (r: CalibrationRow) => ({ ...r }),
});

export const settingMapper = defineMapper(SettingSchema, {
  toRow: (s): SettingRow => ({ key: s.key, valueJson: toJson(s.value) }),
  fromRow: (r: SettingRow) => ({ key: r.key, value: fromJson(r.valueJson) }),
});
