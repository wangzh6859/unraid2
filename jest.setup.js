/**
 * Jest 全局初始化：把原生模块替换成可控的假实现。
 *
 * 冒烟测试只关心「页面能不能渲染出来」，不关心原生能力是否真的工作，
 * 所以这里全部打桩，避免因为 CI 环境没有真机 / 没有原生模块而误报。
 */

// AsyncStorage 官方提供的内存实现
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

// 后台前台服务（原生）
jest.mock('react-native-background-actions', () => ({
  __esModule: true,
  default: {
    start: jest.fn(() => Promise.resolve()),
    stop: jest.fn(() => Promise.resolve()),
    updateNotification: jest.fn(() => Promise.resolve()),
    isRunning: jest.fn(() => false),
  },
}));

// 生物识别（原生）
jest.mock('expo-local-authentication', () => ({
  hasHardwareAsync: jest.fn(() => Promise.resolve(true)),
  isEnrolledAsync: jest.fn(() => Promise.resolve(true)),
  supportedAuthenticationTypesAsync: jest.fn(() => Promise.resolve([1, 2])),
  authenticateAsync: jest.fn(() => Promise.resolve({ success: true })),
}));

// 文档选择器（原生）
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(() => Promise.resolve({ canceled: true, assets: [] })),
}));

// 剪贴板（原生）
jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(() => Promise.resolve(true)),
  getStringAsync: jest.fn(() => Promise.resolve('')),
}));

// 文件系统：给出最小可用实现，避免页面初始化时抛错
jest.mock('expo-file-system', () => ({
  documentDirectory: 'file:///mock/document/',
  cacheDirectory: 'file:///mock/cache/',
  EncodingType: { UTF8: 'utf8', Base64: 'base64' },
  getInfoAsync: jest.fn(() => Promise.resolve({ exists: false, isDirectory: false })),
  readAsStringAsync: jest.fn(() => Promise.resolve('')),
  writeAsStringAsync: jest.fn(() => Promise.resolve()),
  deleteAsync: jest.fn(() => Promise.resolve()),
  makeDirectoryAsync: jest.fn(() => Promise.resolve()),
  copyAsync: jest.fn(() => Promise.resolve()),
  moveAsync: jest.fn(() => Promise.resolve()),
  downloadAsync: jest.fn(() => Promise.resolve({ uri: 'file:///mock/cache/dl.tmp', status: 200 })),
  createDownloadResumable: jest.fn(() => ({
    downloadAsync: jest.fn(() => Promise.resolve({ uri: 'file:///mock/cache/dl.tmp', status: 200 })),
    pauseAsync: jest.fn(() => Promise.resolve()),
    resumeAsync: jest.fn(() => Promise.resolve()),
    savable: jest.fn(() => ({})),
  })),
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: jest.fn(() => Promise.resolve({ granted: false })),
    readDirectoryAsync: jest.fn(() => Promise.resolve([])),
    createFileAsync: jest.fn(() => Promise.resolve('content://mock/file')),
    makeDirectoryAsync: jest.fn(() => Promise.resolve('content://mock/dir')),
    deleteAsync: jest.fn(() => Promise.resolve()),
    moveAsync: jest.fn(() => Promise.resolve()),
  },
}));

// 音视频播放器（原生）
jest.mock('expo-av', () => ({
  Audio: {
    setAudioModeAsync: jest.fn(() => Promise.resolve()),
    Sound: {
      createAsync: jest.fn(() =>
        Promise.resolve({
          sound: {
            playAsync: jest.fn(() => Promise.resolve()),
            unloadAsync: jest.fn(() => Promise.resolve()),
            setOnPlaybackStatusUpdate: jest.fn(),
          },
        })
      ),
    },
  },
  Video: () => null,
  ResizeMode: { CONTAIN: 'contain', COVER: 'cover' },
}));

// 导航 Hook：页面大量使用 useFocusEffect（21 处），它依赖 NavigationContainer
// 上下文。冒烟测试只关心「渲染会不会崩」，所以把它降级成普通 useEffect。
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  const actual = jest.requireActual('@react-navigation/native');
  return {
    ...actual,
    useFocusEffect: (callback) => {
      React.useEffect(() => {
        const cleanup = callback();
        return typeof cleanup === 'function' ? cleanup : undefined;
      }, [callback]);
    },
  };
});

// 网络请求：一律返回空成功响应，页面渲染不应依赖真实服务器
global.fetch = jest.fn(() =>
  Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: () => Promise.resolve({}),
    text: () => Promise.resolve('{}'),
  })
);
