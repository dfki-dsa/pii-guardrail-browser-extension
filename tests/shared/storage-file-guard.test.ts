import { DEFAULT_SETTINGS } from '../../src/shared/constants';
import { loadSettings, saveSettings } from '../../src/shared/storage';

describe('file upload guard settings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('is off by default and asks about unsupported files and images', async () => {
    (chrome.storage.local.get as jest.Mock).mockResolvedValueOnce({});

    await expect(loadSettings()).resolves.toEqual(
      expect.objectContaining({
        fileUploadGuardEnabled: false,
        unsupportedFileBehavior: 'ask',
        unsupportedImageBehavior: 'ask',
      }),
    );
    expect(DEFAULT_SETTINGS.fileUploadGuardEnabled).toBe(false);
  });

  test('fills the three fields in for settings stored before they existed', async () => {
    const {
      fileUploadGuardEnabled: _enabled,
      unsupportedFileBehavior: _file,
      unsupportedImageBehavior: _image,
      ...storedBeforeFields
    } = DEFAULT_SETTINGS;
    (chrome.storage.local.get as jest.Mock).mockResolvedValueOnce({ pg_settings: storedBeforeFields });

    await expect(loadSettings()).resolves.toEqual(
      expect.objectContaining({
        fileUploadGuardEnabled: false,
        unsupportedFileBehavior: 'ask',
        unsupportedImageBehavior: 'ask',
      }),
    );
  });

  test('normalizes invalid stored values to the defaults', async () => {
    (chrome.storage.local.get as jest.Mock).mockResolvedValueOnce({
      pg_settings: {
        ...DEFAULT_SETTINGS,
        fileUploadGuardEnabled: 'yes',
        unsupportedFileBehavior: 'paste-original',
        unsupportedImageBehavior: 42,
      },
    });

    await expect(loadSettings()).resolves.toEqual(
      expect.objectContaining({
        fileUploadGuardEnabled: false,
        unsupportedFileBehavior: 'ask',
        unsupportedImageBehavior: 'ask',
      }),
    );
  });

  test('keeps valid stored values, with images remembered apart from documents', async () => {
    (chrome.storage.local.get as jest.Mock).mockResolvedValueOnce({
      pg_settings: {
        ...DEFAULT_SETTINGS,
        fileUploadGuardEnabled: true,
        unsupportedFileBehavior: 'block',
        unsupportedImageBehavior: 'upload-unreviewed',
      },
    });

    await expect(loadSettings()).resolves.toEqual(
      expect.objectContaining({
        fileUploadGuardEnabled: true,
        unsupportedFileBehavior: 'block',
        unsupportedImageBehavior: 'upload-unreviewed',
      }),
    );
  });

  test('persists a change to each field', async () => {
    (chrome.storage.local.get as jest.Mock).mockResolvedValueOnce({ pg_settings: DEFAULT_SETTINGS });

    await saveSettings({
      fileUploadGuardEnabled: true,
      unsupportedFileBehavior: 'upload-unreviewed',
      unsupportedImageBehavior: 'block',
    });

    expect(chrome.storage.local.set).toHaveBeenCalledWith({
      pg_settings: expect.objectContaining({
        fileUploadGuardEnabled: true,
        unsupportedFileBehavior: 'upload-unreviewed',
        unsupportedImageBehavior: 'block',
      }),
    });
  });
});
