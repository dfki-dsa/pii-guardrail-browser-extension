import { chipReasonMessage, deriveChipReason } from '../../src/shared/page-status-chip-reason';
import type { SystemCompatibilityStatus } from '../../src/shared/message-types';

const healthy: SystemCompatibilityStatus = {
  schemaVersion: 1,
  policyVersion: 2,
  checkedAt: 1,
  browserMemoryGb: 16,
  webGpu: 'available',
  tier: 'ok',
  recommendation: 'none',
  notes: [],
  localAiState: 'enabled',
  runtimeState: 'not-loaded',
  criticalModal: 'none',
};

describe('the file-picker chip reason', () => {
  test('is raised when a page opened a picker the upload guard cannot review', () => {
    expect(deriveChipReason({ status: healthy, unreviewableFilePicker: true })).toBe(
      'file-picker-not-reviewed',
    );
  });

  test('does not need system status to have arrived', () => {
    expect(deriveChipReason({ status: null, unreviewableFilePicker: true })).toBe('file-picker-not-reviewed');
  });

  test('outranks reduced-detection reasons, and is outranked by a missing message box', () => {
    expect(
      deriveChipReason({ status: { ...healthy, localAiState: 'off-user-choice' }, unreviewableFilePicker: true }),
    ).toBe('file-picker-not-reviewed');
    expect(deriveChipReason({ status: healthy, composerMissing: true, unreviewableFilePicker: true })).toBe(
      'composer-not-found',
    );
  });

  test('is absent otherwise', () => {
    expect(deriveChipReason({ status: healthy, unreviewableFilePicker: false })).toBeNull();
    expect(deriveChipReason({ status: healthy })).toBeNull();
  });

  test('says that the file was not reviewed, never that it is clean', () => {
    const { title, detail } = chipReasonMessage('file-picker-not-reviewed');

    expect(title).toBe('File not reviewed');
    expect(detail).toContain('cannot review');
    expect(detail).not.toMatch(/clean|safe/i);
  });
});
