/**
 * 全部页面冒烟渲染测试。
 *
 * 目的不是验证业务逻辑，而是拦住「改完代码一进页面就红屏」这类崩溃。
 * 历史教训：v1.5.255 ~ v1.5.257 连续三个版本都在修
 *   ReferenceError: Property 'xxx' doesn't exist
 * 这类错误只要把页面渲染一次就能暴露，不需要真机、不需要连服务器。
 *
 * 每个页面都用「最不利的输入」渲染：
 *   - 服务器地址与 Token 都未配置
 *   - fetch 返回空对象（等价于服务端返回空数据）
 * 页面必须能优雅降级到空状态，而不是抛异常。
 */

import React from 'react';
import renderer, { act } from 'react-test-renderer';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { ThemeProvider } from '../ThemeContext';

import DashboardScreen from '../screens/DashboardScreen';
import SettingsScreen from '../screens/SettingsScreen';
import DockerDetailsScreen from '../screens/DockerDetailsScreen';
import VmDetailsScreen from '../screens/VmDetailsScreen';
import FilesScreen from '../screens/FilesScreen';
import StorageDetailsScreen from '../screens/StorageDetailsScreen';
import SmartDetailsScreen from '../screens/SmartDetailsScreen';
import CpuDetailsScreen from '../screens/CpuDetailsScreen';
import MemoryDetailsScreen from '../screens/MemoryDetailsScreen';
import GpuDetailsScreen from '../screens/GpuDetailsScreen';
import NetworkDetailsScreen from '../screens/NetworkDetailsScreen';
import DiagnosticsScreen from '../screens/DiagnosticsScreen';

/**
 * 安装一个假的 fetch。
 *
 * 必须同时覆盖 global.fetch 和 global._originalFetch：
 * utils/apiClient.js 在模块加载时把 global.fetch 包了一层拦截器，
 * 真实请求最终落到 global._originalFetch 上。只改前者不会生效。
 *
 * 也不能放在 jest.setup.js 里——那个阶段赋值会被 RN 的 fetch polyfill 覆盖。
 */
function installFetch(handler) {
  const impl = jest.fn((url) => {
    const body = handler ? handler(String(url)) : {};
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  });
  global.fetch = impl;
  global._originalFetch = impl;
  return impl;
}

beforeEach(() => {
  installFetch(null);
});

// 最小可用的导航桩
const navigation = {
  navigate: jest.fn(),
  goBack: jest.fn(),
  push: jest.fn(),
  pop: jest.fn(),
  setOptions: jest.fn(),
  setParams: jest.fn(),
  dispatch: jest.fn(),
  addListener: jest.fn(() => jest.fn()),
  removeListener: jest.fn(),
  isFocused: () => true,
  canGoBack: () => true,
};

const route = (params = {}) => ({ key: 'mock', name: 'Mock', params });

/**
 * 递归收集渲染树中的文本节点。
 * 不能直接 JSON.stringify 整棵树——React Native 的 props 含循环引用。
 */
function collectText(node, out = []) {
  if (node == null) return out;
  if (typeof node === 'string') {
    out.push(node);
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((n) => collectText(n, out));
    return out;
  }
  if (node.children) collectText(node.children, out);
  return out;
}

const CASES = [
  ['DashboardScreen 仪表盘', DashboardScreen, { navigation }],
  ['SettingsScreen 设置', SettingsScreen, { navigation }],
  ['DockerDetailsScreen 容器', DockerDetailsScreen, { navigation, route: route() }],
  ['VmDetailsScreen 虚拟机', VmDetailsScreen, { navigation, route: route() }],
  ['FilesScreen 文件', FilesScreen, { navigation }],
  ['StorageDetailsScreen 存储详情', StorageDetailsScreen, { navigation }],
  ['SmartDetailsScreen SMART 诊断', SmartDetailsScreen, { route: route({ device: 'sdb', name: 'disk1' }) }],
  ['CpuDetailsScreen CPU', CpuDetailsScreen, { navigation, route: route() }],
  ['MemoryDetailsScreen 内存', MemoryDetailsScreen, { navigation, route: route() }],
  ['GpuDetailsScreen GPU', GpuDetailsScreen, { navigation, route: route() }],
  ['NetworkDetailsScreen 网络', NetworkDetailsScreen, { navigation, route: route() }],
  ['DiagnosticsScreen 连接诊断', DiagnosticsScreen, { navigation }],
];

describe.each(CASES)('%s', (_label, Screen, props) => {
  it('在未配置服务器、服务端返回空数据的极端情况下也能完成首次渲染', async () => {
    let tree;
    await act(async () => {
      tree = renderer.create(
        <ThemeProvider>
          <Screen {...props} />
        </ThemeProvider>
      );
      // 放行挂载时的异步请求与状态更新
      await Promise.resolve();
    });

    expect(tree.toJSON()).toBeTruthy();
    await act(async () => {
      tree.unmount();
    });
  });
});

describe('SmartDetailsScreen 回归用例', () => {
  it('硬盘待机、读不到温度时不应崩溃（曾因访问未定义的 disk.temp 红屏）', async () => {
    // 1) 必须已配置服务器，否则页面会走「未配置」空状态，压根不渲染指标区
    await AsyncStorage.setItem('@server_url', 'http://192.168.1.100');
    await AsyncStorage.setItem('@api_token', 'test-token');

    // 2) 让 smart_info 返回一份「没有温度字段」的诊断结果，模拟待机硬盘。
    //    指标区只在 parsed 存在时才渲染，所以这里必须给 parsed。
    installFetch((url) => {
      if (!url.includes('action=smart_info')) return {};
      return {
        status: 'success',
        data: 'SMART overall-health self-assessment test result: PASSED',
        parsed: {
          model: 'TEST DISK',
          capacity: '4000787030016',
          device_type: 'sat',
          health: 'PASSED',
          // 故意不提供 temp
        },
      };
    });

    let tree;
    await act(async () => {
      tree = renderer.create(
        <ThemeProvider>
          <SmartDetailsScreen route={route({ device: 'sdb', name: 'disk1' })} />
        </ThemeProvider>
      );
      await Promise.resolve();
    });

    // 注意：不能对整个渲染树做 JSON.stringify，RN 的 props 里存在循环引用。
    // 这里只递归收集文本节点做断言。
    const texts = collectText(tree.toJSON()).join(' ');
    expect(texts).toContain('待机 / 未知');
    await act(async () => {
      tree.unmount();
    });
  });
});
