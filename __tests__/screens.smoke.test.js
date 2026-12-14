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
    // fetch 已全局打桩为空对象，等价于 smartctl 未返回温度字段
    let tree;
    await act(async () => {
      tree = renderer.create(
        <ThemeProvider>
          <SmartDetailsScreen route={route({ device: 'sdb', name: 'disk1' })} />
        </ThemeProvider>
      );
      await Promise.resolve();
    });

    const json = JSON.stringify(tree.toJSON());
    expect(json).toContain('待机 / 未知');
    await act(async () => {
      tree.unmount();
    });
  });
});
