import React, { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import {
  StyleSheet, Text, View, TextInput, TouchableOpacity, ActivityIndicator,
  KeyboardAvoidingView, Platform, ScrollView, Modal, BackHandler,
  Pressable, RefreshControl, AppState, StatusBar, Keyboard, Animated, Easing,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useFocusEffect } from '@react-navigation/native';
import {
  Folder, Server, Key, File, ChevronLeft, HardDrive, Plus, ArrowDownUp,
  FolderPlus, UploadCloud, DownloadCloud, X, Download, Pencil, Copy, MoveRight,
  Trash2, CheckCircle, Circle, ArrowUp, FolderOpen, Info, Pause, Play,
  RefreshCw, Settings, Check, Search, Filter, Archive, Sparkles,
} from 'lucide-react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import Svg, { Defs, LinearGradient, Stop, Rect } from 'react-native-svg';
import { useTheme } from '../ThemeContext';
import { getDownloadDir, formatBytes } from '../utils/cacheManager';
import FilePreviewer from '../components/FilePreviewer';
import ModernConfirmDialog from '../components/ModernConfirmDialog';
import GlassView from '../components/GlassView';
import { BlurView } from 'expo-blur';
import backgroundTransferManager from '../utils/backgroundTransferManager';
import { apiFetch, apiFetchJson, resetNetworkPool } from '../utils/apiClient';
import { BUNDLED_API_VERSION, BUNDLED_API_CODE } from '../utils/bundledApi';

const STATUS_BAR_HEIGHT = Platform.OS === 'android' ? (StatusBar.currentHeight || 24) : 44;

// Proactively and silently pushes bundled api.php to Unraid server if outdated
async function autoSyncServerApi(cleanBaseUrl, apiToken, serverApiVersionRef, serverMaxUploadSizeRef) {
  try {
    let srvVer = serverApiVersionRef?.current;
    if (!srvVer) {
      const vData = await apiFetchJson(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=version&_t=${Date.now()}`, {}, 3500, 0).catch(() => null);
      if (vData && (vData.api_version || vData.version)) {
        srvVer = vData.api_version || vData.version;
        if (serverApiVersionRef) serverApiVersionRef.current = srvVer;
        if (vData.max_upload_size && serverMaxUploadSizeRef) {
          serverMaxUploadSizeRef.current = Number(vData.max_upload_size);
        }
      }
    }

    if (!srvVer || srvVer < BUNDLED_API_VERSION) {
      console.log(`[AutoSync] Server API (${srvVer || 'unknown'}) < bundled (${BUNDLED_API_VERSION}), pushing update...`);
      const pushRes = await apiFetch(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=update_api_file`, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'X-API-Token': apiToken,
        },
        body: BUNDLED_API_CODE,
      }, 12000, 0);

      const raw = await pushRes.text().catch(() => '');
      let pushJson = null;
      try { pushJson = JSON.parse(raw); } catch (_) {}
      if (pushJson && pushJson.status === 'success') {
        if (serverApiVersionRef) serverApiVersionRef.current = BUNDLED_API_VERSION;
        console.log(`[AutoSync] Successfully synced server api.php to ${BUNDLED_API_VERSION}`);
        // Read fresh upload limits from updated API
        const freshV = await apiFetchJson(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=version&_t=${Date.now()}`, {}, 3500, 0).catch(() => null);
        if (freshV && freshV.max_upload_size && serverMaxUploadSizeRef) {
          serverMaxUploadSizeRef.current = Number(freshV.max_upload_size);
        }
        return true;
      }
    }
  } catch (err) {
    console.log('[AutoSync] Non-blocking push error:', err);
  }
  return false;
}

// Formats bytes with fixed 1 decimal place to prevent layout shift
const formatBytesFixed = (bytes) => {
  if (!bytes || bytes <= 0) return '0.0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  if (i === 0) return `${bytes} B`;
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`;
};

const isArchiveFile = (name) => {
  return /\.(zip|tar\.gz|tgz|tar\.bz2|tbz2|tar\.xz|txz|tar|7z|rar)$/i.test(name || '');
};

export default function FilesScreen({ navigation }) {
  const { colors, isDark } = useTheme();
  const styles = useMemo(() => createStyles(colors, isDark), [colors, isDark]);

  // Modern confirmation & result dialog state
  const [confirmDialog, setConfirmDialog] = useState({
    visible: false,
    type: 'info',
    title: '',
    message: '',
    confirmText: '',
    cancelText: '取消',
    showCancel: true,
    onConfirm: null,
  });

  const showConfirm = ({
    type = 'info',
    title,
    message,
    confirmText,
    cancelText = '取消',
    showCancel = true,
    onConfirm,
  }) => {
    setConfirmDialog({
      visible: true,
      type,
      title,
      message,
      confirmText,
      cancelText,
      showCancel,
      onConfirm: () => {
        setConfirmDialog(prev => ({ ...prev, visible: false }));
        if (onConfirm) onConfirm();
      },
    });
  };

  // Server credentials synced from Settings / AsyncStorage
  const [serverUrl, setServerUrl] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [isConfigured, setIsConfigured] = useState(false);
  const [checkingAuth, setCheckingAuth] = useState(true);

  // File browser state
  const DEFAULT_ROOT = '/mnt/user';
  const [currentPath, setCurrentPath] = useState(DEFAULT_ROOT);
  const [fileList, setFileList] = useState([]);
  const [isLoadingList, setIsLoadingList] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState('name'); // 'name' | 'date' | 'size'
  const [isSearchFocused, setIsSearchFocused] = useState(false);

  const searchInputRef = useRef(null);
  const focusedSearchInputRef = useRef(null);
  const searchAnim = useRef(new Animated.Value(0)).current;

  // 搜索聚焦与退出的状态引用及防抖时间戳，杜绝并发竞态与快速连击
  const isSearchFocusedRef = useRef(false);
  const searchFocusTimestampRef = useRef(0);

  // 绝对状态守卫：无论何时 isSearchFocused 为 false，强行重置 searchAnim 为 0，杜绝缩放下沉假死卡滞
  useEffect(() => {
    if (!isSearchFocused) {
      searchAnim.stopAnimation();
      searchAnim.setValue(0);
      isSearchFocusedRef.current = false;
    } else {
      isSearchFocusedRef.current = true;
    }
  }, [isSearchFocused]);

  const handleFocusSearch = () => {
    if (isSearchFocusedRef.current) return;
    isSearchFocusedRef.current = true;
    searchFocusTimestampRef.current = Date.now();
    setIsSearchFocused(true);

    searchAnim.stopAnimation();
    Animated.timing(searchAnim, {
      toValue: 1,
      duration: 260,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
    setTimeout(() => {
      focusedSearchInputRef.current?.focus();
    }, 60);
  };

  const handleExitSearch = () => {
    // 防误触与连击屏蔽：进入搜索前 300ms 忽略退出点击，杜绝双击穿透立即触发退出
    if (Date.now() - searchFocusTimestampRef.current < 300) {
      return;
    }
    if (!isSearchFocusedRef.current) {
      setIsSearchFocused(false);
      searchAnim.stopAnimation();
      searchAnim.setValue(0);
      return;
    }
    isSearchFocusedRef.current = false;

    Keyboard.dismiss();
    focusedSearchInputRef.current?.blur();
    searchInputRef.current?.blur();

    searchAnim.stopAnimation();
    Animated.timing(searchAnim, {
      toValue: 0,
      duration: 240,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start(({ finished }) => {
      if (finished) {
        setIsSearchFocused(false);
        setSearchQuery('');
      }
    });
  };

  // 搜索岛从常规列表位置平滑上浮置顶的位移与透明度 (彻底消除闪现)
  const SEARCH_START_OFFSET = 60;
  const searchIslandTranslateY = searchAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [SEARCH_START_OFFSET, 0],
  });
  const searchIslandOpacity = searchAnim.interpolate({
    inputRange: [0, 0.15, 1],
    outputRange: [0, 1, 1],
    extrapolate: 'clamp',
  });
  const staticSearchOpacity = searchAnim.interpolate({
    inputRange: [0, 0.25],
    outputRange: [1, 0],
    extrapolate: 'clamp',
  });

  // 全页面下沉与景深缩放动效 (让图中框起来的部分整体大幅下沉)
  const pageSinkTranslateY = searchAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 52],
  });
  const pageSinkScale = searchAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [1, 0.94],
  });
  const backdropOpacity = searchAnim.interpolate({
    inputRange: [0, 1],
    outputRange: [0, 1],
  });
  const searchResultsOpacity = searchAnim.interpolate({
    inputRange: [0, 0.3, 1],
    outputRange: [0, 0, 1],
    extrapolate: 'clamp',
  });

  const hasSearchQuery = (searchQuery || '').trim().length > 0;

  // Selection & UI Modals
  const [multiSelect, setMultiSelect] = useState(false);
  const [selected, setSelected] = useState(new Set());
  const [previewItem, setPreviewItem] = useState(null);
  const [isMenuVisible, setIsMenuVisible] = useState(false);

  // Create folder modal
  const [mkdirVisible, setMkdirVisible] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');

  // Rename modal
  const [renameItem, setRenameItem] = useState(null);
  const [renameValue, setRenameValue] = useState('');

  // Item details modal
  const [detailItem, setDetailItem] = useState(null);

  // Server-side Extract & Compress
  const [extractItem, setExtractItem] = useState(null);
  const [extractCreateSubfolder, setExtractCreateSubfolder] = useState(true);
  const [isExtracting, setIsExtracting] = useState(false);

  const [compressVisible, setCompressVisible] = useState(false);
  const [compressZipName, setCompressZipName] = useState('');
  const [isCompressing, setIsCompressing] = useState(false);

  // Picker modal (Copy / Move destination)
  const [pickerVisible, setPickerVisible] = useState(false);
  const [pickerMode, setPickerMode] = useState(null); // 'move' | 'copy'
  const [pickerItems, setPickerItems] = useState([]);
  const [pickerPath, setPickerPath] = useState(DEFAULT_ROOT);
  const [pickerFolders, setPickerFolders] = useState([]);
  const [pickerLoading, setPickerLoading] = useState(false);

  // Transfer Manager (Uploads & Downloads)
  const [isTransferVisible, setIsTransferVisible] = useState(false);
  const [transfers, setTransfers] = useState([]);
  const activeTasksRef = useRef({}); // taskId -> FileSystem.UploadTask or XHR
  const transferProgressRef = useRef({}); // taskId -> { totalBytes, confirmedBytes, currentChunkLen, chunkStartTime, lastSpeed }
  const isPickingFileRef = useRef(false);
  const serverApiVersionRef = useRef('');
  const serverMaxUploadSizeRef = useRef(15 * 1024 * 1024); // 默认 15MB 安全直传阈值（精准适配 Unraid 默认 16M php.ini 与反代限制）
  const csrfTokenRef = useRef('');

  // Transfer Queue Persistence Key & Reference
  const QUEUE_STORAGE_KEY = '@transfers_queue_v1';
  const transfersRef = useRef([]);
  useEffect(() => {
    transfersRef.current = transfers;
  }, [transfers]);

  const saveTransfersQueue = async (list) => {
    try {
      const sanitized = (list || []).map(t => ({
        id: t.id,
        name: t.name,
        uri: t.uri,
        size: t.size,
        targetPath: t.targetPath,
        type: t.type,
        status: t.status === 'running' ? 'paused' : t.status,
        progress: t.progress || 0,
        transferredBytes: t.transferredBytes || 0,
        totalBytes: t.totalBytes || 0,
        sizeText: t.sizeText || '',
        speedDisplay: t.status === 'running' ? '已暂停' : (t.speedDisplay || ''),
        chunkIndex: t.chunkIndex || 0,
      }));
      await AsyncStorage.setItem(QUEUE_STORAGE_KEY, JSON.stringify(sanitized));
    } catch (err) {
      console.log('[FilesScreen] Failed to save transfers queue:', err);
    }
  };

  // Restore persistent transfer queue on cold boot
  useEffect(() => {
    const loadPersistedTransfers = async () => {
      try {
        const savedQueueJson = await AsyncStorage.getItem(QUEUE_STORAGE_KEY);
        if (savedQueueJson) {
          const parsed = JSON.parse(savedQueueJson);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const restored = parsed.map(t => ({
              ...t,
              status: t.status === 'running' ? 'paused' : t.status,
              speedDisplay: t.status === 'running' ? '已暂停 (可继续)' : (t.speedDisplay || ''),
            }));
            setTransfers(restored);
          }
        }
      } catch (err) {
        console.log('[FilesScreen] Failed to load persisted transfers:', err);
      }
    };
    loadPersistedTransfers();
  }, []);

  // 1-Second Live Refresh Heartbeat for Transfer Task Center
  useEffect(() => {
    const hasRunning = transfers.some(t => t.status === 'running');
    if (!hasRunning) return;

    const timer = setInterval(() => {
      const now = Date.now();
      setTransfers(prev => {
        let hasChanges = false;
        const next = prev.map(t => {
          if (t.status !== 'running') return t;
          const prog = transferProgressRef.current[t.id];
          if (!prog || !prog.totalBytes) return t;

          const { totalBytes, confirmedBytes, currentChunkLen, chunkStartTime, lastSpeed } = prog;
          if (lastSpeed <= 0 || !chunkStartTime) return t;

          const elapsedSec = (now - chunkStartTime) / 1000;
          // Smooth in-flight estimation (capped at 90% of current chunk to never overshoot before server ACK)
          const inFlight = Math.min(currentChunkLen * 0.90, Math.max(0, lastSpeed * elapsedSec));
          const currentBytes = Math.min(totalBytes, Math.round(confirmedBytes + inFlight));
          const pct = Math.min(99, Math.round((currentBytes / Math.max(1, totalBytes)) * 100));
          const speedText = `${formatBytesFixed(lastSpeed)}/s`;
          const sizeText = `${formatBytesFixed(currentBytes)} / ${formatBytesFixed(totalBytes)}`;

          if (t.progress !== pct || t.transferredBytes !== currentBytes || t.speedDisplay !== speedText) {
            hasChanges = true;
            return {
              ...t,
              progress: Math.max(t.progress || 0, pct),
              transferredBytes: Math.max(t.transferredBytes || 0, currentBytes),
              sizeText,
              speedDisplay: speedText,
            };
          }
          return t;
        });
        return hasChanges ? next : prev;
      });
    }, 1000); // Refreshes exactly once every second!

    return () => clearInterval(timer);
  }, [transfers.some(t => t.status === 'running')]);



  /**
   * 💡 Real-Time Sync on Screen Focus:
   * Whenever user navigates to Files tab, check if server URL or token changed in Settings.
   */
  useFocusEffect(
    useCallback(() => {
      let isMounted = true;

      const checkAndSyncConfig = async () => {
        try {
          const savedUrl = await AsyncStorage.getItem('@server_url');
          const savedToken = await AsyncStorage.getItem('@api_token');

          if (!savedUrl || !savedToken) {
            if (isMounted) {
              setServerUrl('');
              setApiToken('');
              setIsConfigured(false);
              setCheckingAuth(false);
            }
            return;
          }

          // If changed or first load
          if (savedUrl !== serverUrl || savedToken !== apiToken || !isConfigured) {
            if (isMounted) {
              setServerUrl(savedUrl);
              setApiToken(savedToken);
              setIsConfigured(true);
              setCheckingAuth(false);
              // Fetch file list with updated credentials
              loadDirectory(savedUrl, savedToken, currentPath || DEFAULT_ROOT);
            }
          }
        } catch (e) {
          console.log('[FilesScreen] Error syncing config:', e);
          if (isMounted) setCheckingAuth(false);
        }
      };

      checkAndSyncConfig();
      return () => { isMounted = false; };
    }, [serverUrl, apiToken, isConfigured, currentPath])
  );

  /**
   * Fetch directory items via Unraid api.php
   */
  const loadDirectory = async (baseUrl, token, path) => {
    if (!baseUrl || !token) return;
    setIsLoadingList(true);
    try {
      const cleanUrl = baseUrl.replace(/\/+$/, '');
      const url = `${cleanUrl}/api.php?token=${encodeURIComponent(token)}&action=file_list&path=${encodeURIComponent(path)}`;
      const data = await apiFetchJson(url, {}, 9000, 1);

      if (data.status === 'success') {

        if (data.csrf_token) {
          csrfTokenRef.current = data.csrf_token;
        }
        if (data.max_upload_size && serverMaxUploadSizeRef) {
          serverMaxUploadSizeRef.current = Number(data.max_upload_size);
        }
        if (data.api_version) {
          serverApiVersionRef.current = data.api_version;
          if (data.api_version < BUNDLED_API_VERSION) {
            autoSyncServerApi(cleanUrl, token, serverApiVersionRef, serverMaxUploadSizeRef);
          }
        }
        const items = (data.items || []).map(it => ({
          ...it,
          href: it.path, // compatibility with previewUtils
        }));
        setFileList(items);
        setCurrentPath(data.current_path || path);
      } else {
        // Fallback to /mnt if /mnt/user was not present
        if (path === DEFAULT_ROOT && path !== '/mnt') {
          loadDirectory(baseUrl, token, '/mnt');
          return;
        }
        showConfirm({ type: 'error', title: '读取目录失败', message: data.message || '服务器拒绝访问', showCancel: false });
      }
    } catch (e) {
      console.log('[FilesScreen] loadDirectory error:', e);
      showConfirm({ type: 'error', title: '网络异常', message: '无法连接到 Unraid 服务器文件模块，请检查网络或代理', showCancel: false });
    } finally {
      setIsLoadingList(false);
      setIsRefreshing(false);
    }
  };

  const ensureCsrfToken = async (baseUrl, token, forceRefresh = false) => {
    if (!forceRefresh && csrfTokenRef.current) return csrfTokenRef.current;
    const cleanUrl = (baseUrl || '').replace(/\/+$/, '');
    try {
      const data = await apiFetchJson(`${cleanUrl}/api.php?token=${encodeURIComponent(token)}&action=csrf_token&_t=${Date.now()}`, {}, 4000, 0).catch(() => null);
      if (data && data.csrf_token) {
        csrfTokenRef.current = data.csrf_token;
        return data.csrf_token;
      }
    } catch (_) {}
    return csrfTokenRef.current || '';
  };

  useEffect(() => {
    const sub = AppState.addEventListener('change', nextAppState => {
      if (nextAppState === 'active') {
        resetNetworkPool();
        if (serverUrl && apiToken && !isPickingFileRef.current) {
          setTimeout(() => {
            loadDirectory(serverUrl, apiToken, currentPath || DEFAULT_ROOT);
          }, 300);
        }
      }
    });
    return () => {
      sub.remove();
    };
  }, [serverUrl, apiToken, currentPath]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    resetNetworkPool();
    await loadDirectory(serverUrl, apiToken, currentPath);
  }, [serverUrl, apiToken, currentPath]);

  // Path navigation helpers
  const isAtRoot = currentPath === '/mnt' || currentPath === DEFAULT_ROOT;

  const goBack = useCallback(() => {
    if (isAtRoot) return;
    const p = currentPath.endsWith('/') ? currentPath.slice(0, -1) : currentPath;
    const parent = p.substring(0, p.lastIndexOf('/')) || '/mnt';
    loadDirectory(serverUrl, apiToken, parent);
  }, [currentPath, isAtRoot, serverUrl, apiToken]);

  // Click & Selection handlers
  const enterMultiSelect = (item) => {
    setMultiSelect(true);
    setSelected(new Set([item.path]));
  };

  const exitMultiSelect = () => {
    setMultiSelect(false);
    setSelected(new Set());
  };

  const toggleSelect = (item) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(item.path)) next.delete(item.path);
      else next.add(item.path);
      return next;
    });
  };

  const isSelected = (path) => selected.has(path);

  const toggleSelectAll = () => {
    if (selected.size === filteredFiles.length) setSelected(new Set());
    else setSelected(new Set(filteredFiles.map(f => f.path)));
  };

  const handleFileClick = (item) => {
    if (multiSelect) {
      toggleSelect(item);
      return;
    }
    if (item.isFolder) {
      loadDirectory(serverUrl, apiToken, item.path);
      return;
    }
    if (isArchiveFile(item.name)) {
      setDetailItem(item);
      return;
    }
    setPreviewItem(item);
  };

  const handleLongPress = (item) => {
    if (!multiSelect) enterMultiSelect(item);
    else toggleSelect(item);
  };

  // Direct URL helper for previewers
  const getDirectUrl = (filePath) => {
    return `${serverUrl}/api.php?token=${apiToken}&action=file_stream&path=${encodeURIComponent(filePath)}`;
  };

  // =========================================================================
  // Advanced Upload Task Manager (Complete Refactored Version)
  // =========================================================================
  const handleUpload = () => {
    setIsMenuVisible(false);

    if (currentPath === '/mnt' || currentPath === DEFAULT_ROOT) {
      showConfirm({
        type: 'warning',
        title: '无法直接上传到共享根目录',
        message: 'Unraid 根目录不允许直接存放散装文件。请先进入具体的共享文件夹（例如 downloads、appdata 等）后再点击上传。',
        confirmText: '我知道了',
        showCancel: false,
      });
      return;
    }

    if (isPickingFileRef.current) return;
    isPickingFileRef.current = true;
    setTimeout(async () => {
      try {
        const result = await DocumentPicker.getDocumentAsync({
          type: '*/*',
          copyToCacheDirectory: true, // Native Java streams into sandbox cache file://, fixing SAF permission crashes on first pick
          multiple: false,
        });

        if (result.canceled || !result.assets || result.assets.length === 0) {
          return;
        }

        const file = result.assets[0];
        const fileUri = file.uri;
        let chosenName = file.name;
        if (!chosenName || chosenName === 'undefined') {
          const u = fileUri || '';
          const slash = u.lastIndexOf('/');
          chosenName = slash >= 0 ? decodeURIComponent(u.substring(slash + 1)) : ('upload_' + Date.now());
        }

        const taskId = 'up_' + Date.now();
        const newTask = {
          id: taskId,
          name: chosenName,
          uri: fileUri,
          size: file.size || 0,
          targetPath: currentPath,
          type: '上传',
          status: 'running',
          progress: 0,
          transferredBytes: 0,
          totalBytes: file.size || 0,
          sizeText: `0.0 B / ${formatBytesFixed(file.size || 0)}`,
          speedDisplay: '正在连接传输...',
          chunkIndex: 0,
        };

        setTransfers(prev => {
          const next = [newTask, ...prev];
          saveTransfersQueue(next);
          return next;
        });

        startUploadTask(newTask);

        setTimeout(() => {
          setIsTransferVisible(true);
        }, 500);
      } catch (e) {
        console.log('[Upload] DocumentPicker error:', e);
        showConfirm({
          type: 'warning',
          title: '选择文件异常',
          message: e.message || '打开文件选择器失败',
          confirmText: '知道了',
          showCancel: false,
        });
      } finally {
        setTimeout(() => {
          isPickingFileRef.current = false;
        }, 800);
      }
    }, 250);
  };

  const startUploadTask = async (taskItem) => {
    const taskId = taskItem.id;
    const abortController = new AbortController();
    activeTasksRef.current[taskId] = { abortController, cancelled: false };

    try {
      await backgroundTransferManager.notifyTransferStarted(taskItem);
    } catch (_) {}

    const workingUriOriginal = taskItem.uri;
    const tempChunkUri = FileSystem.cacheDirectory + `chunk_${taskId}.tmp`;
    const tempSourceUri = FileSystem.cacheDirectory + `source_${taskId}.tmp`;
    let workingUri = workingUriOriginal;
    let usingTempSource = false;

    try {
      // expo-file-system's readAsStringAsync does not support content:// URIs directly.
      // We safely buffer it to a local file streamingly (which doesn't cause OOM).
      if (workingUriOriginal.startsWith('content://')) {
        setTransfers(prev => prev.map(t => (t.id === taskId ? {
          ...t,
          status: 'running',
          speedDisplay: '正在缓冲流...',
        } : t)));
        try {
          await FileSystem.copyAsync({ from: workingUriOriginal, to: tempSourceUri });
          workingUri = tempSourceUri;
          usingTempSource = true;
        } catch (copyErr) {
          throw new Error('无法读取系统文件，请检查存储权限或更换选择器: ' + copyErr.message);
        }
      }

      let totalSize = taskItem.size || 0;
      try {
        const fileInfo = await FileSystem.getInfoAsync(workingUri);
        if (fileInfo && fileInfo.exists && fileInfo.size !== undefined && fileInfo.size !== null) {
          totalSize = fileInfo.size;
        }
      } catch (_) {}

      const cleanBaseUrl = (serverUrl || '').replace(/\/+$/, '');
      await autoSyncServerApi(cleanBaseUrl, apiToken, serverApiVersionRef, serverMaxUploadSizeRef);

      setTransfers(prev => prev.map(t => (t.id === taskId ? {
        ...t,
        status: 'running',
        speedDisplay: '正在连接传输...',
      } : t)));

      let finalServerResult = null;
      let savedPath = `${taskItem.targetPath}/${taskItem.name}`;
      let activeCsrf = await ensureCsrfToken(cleanBaseUrl, apiToken);

      // =========================================================================
      // 🚀 智能双模极速传输：模式一【原生流式直传】(用于 <= 15MB 默认安全阈值或服务端实测上限)
      // 原生 OkHttp Socket 直推，0% Base64 膨胀，0 CPU 转义，满带宽 30~80MB/s 瞬间完成！
      // =========================================================================
      const srvLimit = serverMaxUploadSizeRef?.current > 0 ? serverMaxUploadSizeRef.current : (15 * 1024 * 1024);
      const safeDirectThreshold = Math.min(32 * 1024 * 1024, Math.max(2 * 1024 * 1024, srvLimit));

      let directStreamSuccess = false;
      const canDirectStream = (Number(taskItem.chunkIndex) || 0) === 0 && (totalSize > 0 && totalSize <= safeDirectThreshold);

      if (canDirectStream) {
        try {
          setTransfers(prev => prev.map(t => (t.id === taskId ? {
            ...t,
            status: 'running',
            speedDisplay: '正在极速直传...',
          } : t)));

          const csrfQuery = activeCsrf ? `&csrf_token=${encodeURIComponent(activeCsrf)}` : '';
          const uploadUrl = `${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}${csrfQuery}&action=file_upload&path=${encodeURIComponent(taskItem.targetPath)}&filename=${encodeURIComponent(taskItem.name)}&size=${totalSize}`;

          const formData = new FormData();
          formData.append('file', {
            uri: workingUri,
            name: taskItem.name,
            type: 'application/octet-stream',
          });
          formData.append('path', taskItem.targetPath);
          formData.append('filename', taskItem.name);
          formData.append('size', String(totalSize));
          if (activeCsrf) {
            formData.append('csrf_token', activeCsrf);
          }

          let lastTime = Date.now();
          let lastLoaded = 0;
          let smoothedSpeed = 0;

          // 初始化 1 秒动态刷新跟踪器
          transferProgressRef.current[taskId] = {
            totalBytes: totalSize,
            confirmedBytes: 0,
            currentChunkLen: totalSize,
            chunkStartTime: Date.now(),
            lastSpeed: 0,
          };

          const xhr = new XMLHttpRequest();
          activeTasksRef.current[taskId].xhr = xhr;

          const streamResult = await new Promise((resolve, reject) => {
            xhr.upload.onprogress = (event) => {
              if (event.lengthComputable && event.total > 0) {
                const loaded = event.loaded;
                const now = Date.now();
                const dt = (now - lastTime) / 1000;
                if (dt >= 0.2) {
                  const bytesDiff = loaded - lastLoaded;
                  const instSpeed = Math.max(0, bytesDiff / dt);
                  smoothedSpeed = smoothedSpeed > 0 ? (smoothedSpeed * 0.65 + instSpeed * 0.35) : instSpeed;
                  lastTime = now;
                  lastLoaded = loaded;
                }

                if (transferProgressRef.current[taskId]) {
                  transferProgressRef.current[taskId].confirmedBytes = loaded;
                  transferProgressRef.current[taskId].lastSpeed = smoothedSpeed;
                  transferProgressRef.current[taskId].chunkStartTime = now;
                }

                // 传输过程中最高显示 95%，留出 5% 待服务端物理落盘强校验确认后再标为 100%，杜绝误报
                const pct = Math.min(95, Math.max(1, Math.round((loaded / event.total) * 95)));
                setTransfers(prev => prev.map(t => (t.id === taskId ? {
                  ...t,
                  status: 'running',
                  progress: pct,
                  transferredBytes: loaded,
                  totalBytes: totalSize,
                  sizeText: `${formatBytesFixed(loaded)} / ${formatBytesFixed(totalSize)}`,
                  speedDisplay: smoothedSpeed > 0 ? `${formatBytesFixed(smoothedSpeed)}/s` : '正在传输...',
                } : t)));
              }
            };

            xhr.onload = () => {
              let resJson = null;
              try {
                resJson = JSON.parse(xhr.responseText);
              } catch (_) {}
              resolve({
                status: xhr.status,
                resJson,
                responseText: xhr.responseText || '',
              });
            };

            xhr.onerror = () => reject(new Error(`网络传输异常 (XHR 状态: ${xhr.status || 0})`));
            xhr.ontimeout = () => reject(new Error('上传请求超时'));
            xhr.onabort = () => reject(new Error('Upload aborted by user'));

            xhr.open('POST', uploadUrl);
            xhr.timeout = 120000;
            xhr.setRequestHeader('X-API-Token', apiToken);
            if (activeCsrf) {
              xhr.setRequestHeader('X-CSRF-Token', activeCsrf);
            }
            xhr.send(formData);
          });

          if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
            delete transferProgressRef.current[taskId];
            return;
          }

          if (streamResult.status === 200 && streamResult.resJson && streamResult.resJson.status === 'success') {
            const diskSize = Number(streamResult.resJson.size);
            if (diskSize === totalSize || totalSize === 0) {
              directStreamSuccess = true;
              finalServerResult = streamResult.resJson;
              if (streamResult.resJson.path) savedPath = streamResult.resJson.path;
              setTransfers(prev => prev.map(t => (t.id === taskId ? {
                ...t,
                status: 'success',
                progress: 100,
                transferredBytes: totalSize,
                totalBytes: totalSize,
                sizeText: `${formatBytesFixed(totalSize)} / ${formatBytesFixed(totalSize)}`,
                speedDisplay: '已完成',
              } : t)));
            } else {
              console.log(`[Upload] Direct stream size mismatch (server=${diskSize}, expected=${totalSize}), falling back to chunk engine...`);
            }
          } else {
            console.log(`[Upload] Direct stream returned HTTP ${streamResult.status}, falling back to chunk engine...`);
          }
        } catch (streamErr) {
          if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
            delete transferProgressRef.current[taskId];
            return;
          }
          console.log('[Upload] Direct stream error:', streamErr.message, ', falling back to chunk engine...');
        }
      }

      // =========================================================================
      // ⚡ 模式二【超高速流水线分片引擎】(用于 > 15MB 大文件、断点续传或直传降级)
      // 4MB 块对齐分片，全异步后台流水线预读，支持任意尺寸大文件安全稳定落盘
      // =========================================================================
      if (!directStreamSuccess) {
        if (canDirectStream) {
          setTransfers(prev => prev.map(t => (t.id === taskId ? {
            ...t,
            status: 'running',
            progress: 0,
            transferredBytes: 0,
            sizeText: `0.0 B / ${formatBytesFixed(totalSize)}`,
            speedDisplay: '直传超限，智能切换分片传输...',
          } : t)));
        }
        const CHUNK_SIZE = 4 * 1024 * 1024; // 4MB chunks (4096KB 块对齐)
        const totalChunks = totalSize > 0 ? Math.ceil(totalSize / CHUNK_SIZE) : 1;
        let startChunk = Number(taskItem.chunkIndex) || 0;
        if (startChunk >= totalChunks) startChunk = 0;

        let lastTime = Date.now();
        let lastLoaded = startChunk * CHUNK_SIZE;
        let smoothedSpeed = 0;

        // 初始化分片进度跟踪器
        transferProgressRef.current[taskId] = {
          totalBytes: totalSize,
          confirmedBytes: startChunk * CHUNK_SIZE,
          currentChunkLen: 0,
          chunkStartTime: Date.now(),
          lastSpeed: 0,
        };

        // 异步预读切片（后台执行，免除主线程停顿）
        const prepareChunkSlice = async (chunkIdx) => {
          const off = chunkIdx * CHUNK_SIZE;
          const len = totalSize > 0 ? Math.min(CHUNK_SIZE, totalSize - off) : 0;
          if (len <= 0) return { base64Data: '', encodedData: '', len: 0 };
          try {
            const base64Data = await FileSystem.readAsStringAsync(workingUri, {
              encoding: FileSystem.EncodingType.Base64,
              position: off,
              length: len,
            });
            const encodedData = encodeURIComponent(base64Data);
            return { base64Data, encodedData, len };
          } catch (readErr) {
            console.log(`[Upload] prepareChunkSlice error at chunk ${chunkIdx}:`, readErr);
            throw readErr;
          }
        };

        let nextChunkPromise = null;
        const startNextPrefetch = (idx) => {
          if (idx < totalChunks) {
            nextChunkPromise = prepareChunkSlice(idx).catch(() => null);
          } else {
            nextChunkPromise = null;
          }
        };

        startNextPrefetch(startChunk);

        for (let i = startChunk; i < totalChunks; i++) {
          if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
            delete transferProgressRef.current[taskId];
            return;
          }

          const offset = i * CHUNK_SIZE;
          const currentChunkLen = totalSize > 0 ? Math.min(CHUNK_SIZE, totalSize - offset) : 0;

          let chunkPayload = null;
          if (currentChunkLen > 0) {
            if (nextChunkPromise) {
              chunkPayload = await nextChunkPromise;
            }
            if (!chunkPayload || !chunkPayload.encodedData) {
              chunkPayload = await prepareChunkSlice(i);
            }
          }

          startNextPrefetch(i + 1);

          const encodedData = chunkPayload?.encodedData || '';

          if (transferProgressRef.current[taskId]) {
            transferProgressRef.current[taskId].confirmedBytes = offset;
            transferProgressRef.current[taskId].currentChunkLen = currentChunkLen;
            transferProgressRef.current[taskId].chunkStartTime = Date.now();
          }

          let chunkSuccess = false;
          let serverChunkRes = null;

          for (let attempt = 0; attempt < 3; attempt++) {
            if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
              delete transferProgressRef.current[taskId];
              return;
            }
            if (attempt > 0) {
              activeCsrf = await ensureCsrfToken(cleanBaseUrl, apiToken, true);
            }

            const csrfQuery = activeCsrf ? `&csrf_token=${encodeURIComponent(activeCsrf)}` : '';
            const chunkUrl = `${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}${csrfQuery}&action=file_chunk`;

            const formBody = [
              `action=file_chunk`,
              activeCsrf ? `csrf_token=${encodeURIComponent(activeCsrf)}` : '',
              `path=${encodeURIComponent(taskItem.targetPath)}`,
              `filename=${encodeURIComponent(taskItem.name)}`,
              `chunk_index=${i}`,
              `total_chunks=${totalChunks}`,
              `offset=${offset}`,
              `total_size=${totalSize}`,
              `data=${encodedData}`,
            ].filter(Boolean).join('&');

            let res = null;
            try {
              res = await apiFetch(chunkUrl, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
                  'X-API-Token': apiToken,
                  ...(activeCsrf ? { 'X-CSRF-Token': activeCsrf } : {}),
                },
                body: formBody,
                signal: abortController.signal,
              }, 60000, 1);

              const rawText = (await res.text()).trim();
              let resJson = null;
              if (rawText) {
                try {
                  resJson = JSON.parse(rawText);
                } catch (_) {
                  const sIdx = rawText.indexOf('{');
                  const eIdx = rawText.lastIndexOf('}');
                  if (sIdx !== -1 && eIdx > sIdx) {
                    try {
                      resJson = JSON.parse(rawText.substring(sIdx, eIdx + 1));
                    } catch (_) {}
                  }
                }
              }

              if (res.status === 200 && resJson && resJson.status === 'success') {
                chunkSuccess = true;
                serverChunkRes = resJson;
                if (resJson.path) savedPath = resJson.path;
                break;
              } else {
                // Fallback debug log check
                if (res.status === 200 && (!resJson || resJson.status !== 'success')) {
                  try {
                    const dbgRes = await apiFetchJson(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=upload_debug&_t=${Date.now()}`, {}, 4000, 0).catch(() => null);
                    if (dbgRes && dbgRes.log) {
                      const cleanItemName = (taskItem.name || '').replace(/.*[\/\\]/, '');
                      const hasOk = dbgRes.log.includes(`chunk=${i}/${totalChunks}`) ||
                                    dbgRes.log.includes(`chunk_ok: file=${cleanItemName}`);
                      if (hasOk) {
                        chunkSuccess = true;
                        serverChunkRes = { status: 'success', verified_via_debug_log: true };
                        break;
                      }
                    }
                  } catch (_) {}
                }

                if (res?.status === 413) {
                  throw new Error(`分片大小超出外部反代限制 (HTTP 413 Payload Too Large)，请在反向代理配置中增加 client_max_body_size 10m;`);
                }

                if (resJson && resJson.status === 'error') {
                  throw new Error(resJson.message || '分片写入失败');
                }
                throw new Error(`服务端异常响应 (HTTP ${res?.status || 0})`);
              }
            } catch (err) {
              if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
                delete transferProgressRef.current[taskId];
                return;
              }
              if (err.message && err.message.includes('413')) throw err;
              if (attempt === 2) throw err;
              await new Promise(r => setTimeout(r, 600 * (attempt + 1)));
            }
          }

          if (!chunkSuccess) {
            if (abortController.signal.aborted || activeTasksRef.current[taskId]?.cancelled) {
              return;
            }
            throw new Error(`分片 ${i + 1}/${totalChunks} 上传失败，请检查网络连接`);
          }

          finalServerResult = serverChunkRes;

          const now = Date.now();
          const dt = (now - lastTime) / 1000;
          const currentTransferred = Math.min(totalSize, offset + currentChunkLen);
          if (dt >= 0.25) {
            const bytesDiff = currentTransferred - lastLoaded;
            const instSpeed = Math.max(0, bytesDiff / dt);
            smoothedSpeed = smoothedSpeed > 0 ? (smoothedSpeed * 0.65 + instSpeed * 0.35) : instSpeed;
            lastTime = now;
            lastLoaded = currentTransferred;
          }

          if (transferProgressRef.current[taskId]) {
            transferProgressRef.current[taskId].confirmedBytes = currentTransferred;
            transferProgressRef.current[taskId].currentChunkLen = 0;
            transferProgressRef.current[taskId].chunkStartTime = now;
            transferProgressRef.current[taskId].lastSpeed = smoothedSpeed;
          }

          const isLastChunk = (i + 1 >= totalChunks);
          const pct = isLastChunk ? 100 : Math.min(99, Math.round((currentTransferred / Math.max(1, totalSize)) * 100));

          setTransfers(prev => {
            const next = prev.map(t => (t.id === taskId ? {
              ...t,
              status: isLastChunk ? 'success' : 'running',
              progress: pct,
              transferredBytes: isLastChunk ? totalSize : currentTransferred,
              totalBytes: totalSize,
              sizeText: `${formatBytesFixed(isLastChunk ? totalSize : currentTransferred)} / ${formatBytesFixed(totalSize)}`,
              speedDisplay: isLastChunk ? '已完成' : (smoothedSpeed > 0 ? `${formatBytesFixed(smoothedSpeed)}/s` : '正在传输...'),
              chunkIndex: isLastChunk ? 0 : (i + 1),
            } : t));
            if (isLastChunk || i % 5 === 0) {
              saveTransfersQueue(next);
            }
            return next;
          });
        }
      }

      // Cleanup temp chunk file
      try {
        await FileSystem.deleteAsync(tempChunkUri, { idempotent: true });
      } catch (_) {}
      if (usingTempSource) {
        try {
          await FileSystem.deleteAsync(tempSourceUri, { idempotent: true });
        } catch (_) {}
      }

      if (!finalServerResult || finalServerResult.status !== 'success') {
        throw new Error(finalServerResult?.message || '文件落盘确认失败，请重试');
      }

      delete activeTasksRef.current[taskId];
      delete transferProgressRef.current[taskId];

      // Mark success in transfer list
      setTransfers(prev => {
        const next = prev.map(t => (t.id === taskId ? {
          ...t,
          status: 'success',
          progress: 100,
          transferredBytes: totalSize,
          totalBytes: totalSize,
          sizeText: `${formatBytesFixed(totalSize)} / ${formatBytesFixed(totalSize)}`,
          speedDisplay: '已完成',
          chunkIndex: 0,
        } : t));
        saveTransfersQueue(next);
        return next;
      });

      // Directly refresh file list of current directory
      const dirToReload = taskItem.targetPath || currentPath;
      await loadDirectory(cleanBaseUrl, apiToken, dirToReload);

      try {
        await backgroundTransferManager.notifyTransferEnded(taskId, 'success', {
          name: taskItem.name,
          sizeText: formatBytesFixed(totalSize),
        });
      } catch (_) {}

      showConfirm({
        type: 'success',
        title: '上传成功',
        message: `文件 "${taskItem.name}" 已成功上传至 Unraid 存储：\n${savedPath}`,
        confirmText: '好的',
        showCancel: false,
      });

    } catch (err) {
      delete activeTasksRef.current[taskId];
      delete transferProgressRef.current[taskId];

      // Cleanup temp chunks on error/cancel
      try {
        await FileSystem.deleteAsync(tempChunkUri, { idempotent: true });
      } catch (_) {}
      if (usingTempSource) {
        try {
          await FileSystem.deleteAsync(tempSourceUri, { idempotent: true });
        } catch (_) {}
      }

      const isCancelled = abortController.signal.aborted || (activeTasksRef.current[taskId]?.cancelled) || err.name === 'AbortError' || (err.message && err.message.includes('abort'));

      try {
        await backgroundTransferManager.notifyTransferEnded(taskId, isCancelled ? 'paused' : 'error', {
          name: taskItem.name,
        });
      } catch (_) {}

      if (isCancelled) {
        setTransfers(prev => {
          const next = prev.map(t => (t.id === taskId ? {
            ...t,
            status: 'paused',
            speedDisplay: '已暂停',
          } : t));
          saveTransfersQueue(next);
          return next;
        });
      } else {
        setTransfers(prev => {
          const next = prev.map(t => (t.id === taskId ? {
            ...t,
            status: 'error',
            speedDisplay: '失败',
          } : t));
          saveTransfersQueue(next);
          return next;
        });

        showConfirm({
          type: 'warning',
          title: '上传失败',
          message: err.message || '网络中断或服务端未响应',
          confirmText: '知道了',
          showCancel: false,
        });
      }
    }
  };

  // Pause / Cancel active upload
  const pauseUploadTask = (taskId) => {
    try {
      const task = activeTasksRef.current[taskId];
      if (task) {
        task.cancelled = true;
        if (task.abortController) {
          try {
            task.abortController.abort();
          } catch (_) {}
        }
        if (task.uploadTask && typeof task.uploadTask.cancelAsync === 'function') {
          try {
            task.uploadTask.cancelAsync();
          } catch (_) {}
        }
        if (task.xhr && typeof task.xhr.abort === 'function') {
          try {
            task.xhr.abort();
          } catch (_) {}
        }
      }
    } catch (_) {}
    try {
      backgroundTransferManager.notifyTransferEnded(taskId, 'paused');
    } catch (_) {}
    delete transferProgressRef.current[taskId];
    setTransfers(prev => {
      const next = prev.map(t => {
        if (t.id === taskId) {
          return {
            ...t,
            status: 'paused',
            speedDisplay: '已暂停(可续传)',
          };
        }
        return t;
      });
      saveTransfersQueue(next);
      return next;
    });
  };

  // Resume / Retry upload
  const resumeUploadTask = (taskItem) => {
    let latestItem = taskItem;
    setTransfers(prev => {
      const found = prev.find(t => t.id === taskItem.id);
      if (found) latestItem = found;
      const next = prev.map(t => (t.id === taskItem.id ? {
        ...t,
        status: 'running',
        speedDisplay: (latestItem.chunkIndex && latestItem.chunkIndex > 0) ? '断点续传中...' : '准备续传...',
      } : t));
      saveTransfersQueue(next);
      return next;
    });
    setTimeout(() => startUploadTask(latestItem), 80);
  };

  // Delete a single transfer record
  const deleteTransferRecord = (taskId) => {
    try {
      pauseUploadTask(taskId);
    } catch (_) {}
    setTransfers(prev => {
      try {
        const itemToDelete = prev.find(t => t.id === taskId);
        const delUri = itemToDelete?.cachedUri || itemToDelete?.uri;
        if (delUri && FileSystem?.cacheDirectory && delUri.startsWith(FileSystem.cacheDirectory + 'up_')) {
          FileSystem.deleteAsync(delUri, { idempotent: true }).catch(() => {});
        }
      } catch (_) {}
      const next = prev.filter(t => t.id !== taskId);
      saveTransfersQueue(next);
      return next;
    });
  };

  // Clear completed transfer records
  const clearCompletedTransfers = () => {
    setTransfers(prev => {
      const next = prev.filter(t => t.status !== 'success');
      saveTransfersQueue(next);
      return next;
    });
  };

  // =========================================================================
  // Download Manager
  // =========================================================================
  const handleDownload = async (item) => {
    // taskId 必须在 try 外声明：catch 分支需要用它回写失败状态，
    // 若声明在 try 块内（const 为块级作用域）会导致下载失败时抛
    // ReferenceError 红屏，反而掩盖真实的失败原因。
    const taskId = 'dl_' + Date.now();
    try {
      const dir = await getDownloadDir();
      setPreviewItem(null);
      const newTask = {
        id: taskId,
        name: item.name,
        type: '下载',
        status: 'running',
        progress: 0,
        transferredBytes: 0,
        totalBytes: item.size || 0,
        sizeText: `${formatBytesFixed(0)} / ${formatBytesFixed(item.size || 0)}`,
        speedDisplay: '正在下载...',
      };
      setTransfers(prev => {
        const next = [newTask, ...prev];
        saveTransfersQueue(next);
        return next;
      });
      setIsTransferVisible(true);
      await backgroundTransferManager.notifyTransferStarted(newTask);

      const downloadUrl = getDirectUrl(item.path);
      const localUri = FileSystem.cacheDirectory + 'dl_' + Date.now() + '_' + encodeURIComponent(item.name);

      const res = await FileSystem.downloadAsync(downloadUrl, localUri);

      if (dir.uri.startsWith('content://')) {
        const base64Data = await FileSystem.readAsStringAsync(res.uri, { encoding: FileSystem.EncodingType.Base64 });
        const newFileUri = await FileSystem.StorageAccessFramework.createFileAsync(dir.uri, item.name, 'application/octet-stream');
        await FileSystem.writeAsStringAsync(newFileUri, base64Data, { encoding: FileSystem.EncodingType.Base64 });
      } else {
        const destUri = dir.uri + encodeURIComponent(item.name);
        await FileSystem.copyAsync({ from: res.uri, to: destUri });
      }

      await FileSystem.deleteAsync(localUri, { idempotent: true }).catch(() => {});
      await backgroundTransferManager.notifyTransferEnded(taskId, 'success', {
        name: item.name,
        sizeText: formatBytesFixed(item.size || 0),
      });
      setTransfers(prev => {
        const next = prev.map(t => (t.id === taskId ? {
          ...t,
          status: 'success',
          progress: 100,
          transferredBytes: item.size || 0,
          totalBytes: item.size || 0,
          sizeText: `${formatBytesFixed(item.size || 0)} / ${formatBytesFixed(item.size || 0)}`,
          speedDisplay: '下载完成',
        } : t));
        saveTransfersQueue(next);
        return next;
      });
    } catch (e) {
      console.log('[FilesScreen] Download error:', e);
      await backgroundTransferManager.notifyTransferEnded(taskId, 'error', {
        name: item.name,
      });
      showConfirm({
        type: 'warning',
        title: '下载失败',
        message: e.message || '网络或存储权限异常',
        confirmText: '知道了',
        showCancel: false,
      });
      setTransfers(prev => {
        const next = prev.map(t => ((t.id === taskId || (t.name === item.name && t.status === 'running')) ? {
          ...t,
          status: 'error',
          speedDisplay: '下载中断',
        } : t));
        saveTransfersQueue(next);
        return next;
      });
    }
  };

  const handleBatchDownload = async () => {
    const items = fileList.filter(f => selected.has(f.path) && !f.isFolder);
    if (items.length === 0) {
      showConfirm({
        type: 'info',
        title: '提示',
        message: '请选择要下载的文件（文件夹暂不支持批量打包下载）',
        confirmText: '好的',
        showCancel: false,
      });
      return;
    }
    setPreviewItem(null);
    for (const it of items) {
      await handleDownload(it);
    }
    exitMultiSelect();
  };

  // =========================================================================
  // File & Folder Operations (Mkdir, Rename, Delete, Move, Copy)
  // =========================================================================
  const confirmCreateFolder = async () => {
    const name = newFolderName.trim();
    if (!name) return;
    try {
      const url = `${serverUrl}/api.php?token=${apiToken}&action=file_mkdir&path=${encodeURIComponent(currentPath)}&name=${encodeURIComponent(name)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.status === 'success') {
        setMkdirVisible(false);
        setNewFolderName('');
        loadDirectory(serverUrl, apiToken, currentPath);
      } else {
        showConfirm({ type: 'error', title: '创建失败', message: data.message || '服务器拒绝创建', showCancel: false });
      }
    } catch (e) {
      showConfirm({ type: 'error', title: '创建异常', message: e.message, showCancel: false });
    }
  };

  const confirmRename = async () => {
    const newName = renameValue.trim();
    if (!newName || !renameItem) return;
    if (newName === renameItem.name) {
      setRenameItem(null);
      return;
    }
    try {
      const url = `${serverUrl}/api.php?token=${apiToken}&action=file_rename&path=${encodeURIComponent(renameItem.path)}&new_name=${encodeURIComponent(newName)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.status === 'success') {
        setRenameItem(null);
        loadDirectory(serverUrl, apiToken, currentPath);
      } else {
        showConfirm({ type: 'error', title: '重命名失败', message: data.message || '服务器拒绝', showCancel: false });
      }
    } catch (e) {
      showConfirm({ type: 'error', title: '重命名异常', message: e.message, showCancel: false });
    }
  };

  const doDelete = async (item) => {
    try {
      const url = `${serverUrl}/api.php?token=${apiToken}&action=file_delete&path=${encodeURIComponent(item.path)}`;
      const res = await fetch(url);
      const data = await res.json();
      return data.status === 'success';
    } catch (e) {
      return false;
    }
  };

  const handleDelete = (item) => {
    showConfirm({
      type: 'danger',
      title: '确认删除',
      message: `确定彻底删除 ${item.isFolder ? '文件夹' : '文件'} \n"${item.name}" 吗？\n此操作不可撤销！`,
      confirmText: '彻底删除',
      onConfirm: async () => {
        const ok = await doDelete(item);
        if (ok) {
          setDetailItem(null);
          loadDirectory(serverUrl, apiToken, currentPath);
        } else {
          showConfirm({
            type: 'warning',
            title: '删除失败',
            message: '服务器拒绝删除，请检查操作权限。',
            confirmText: '知道了',
            showCancel: false,
          });
        }
      },
    });
  };

  const handleBatchDelete = () => {
    const items = fileList.filter(f => selected.has(f.path));
    if (items.length === 0) return;
    showConfirm({
      type: 'danger',
      title: '批量删除确认',
      message: `确定要彻底删除选中的 ${items.length} 个项目吗？\n此操作不可恢复！`,
      confirmText: '全部删除',
      onConfirm: async () => {
        for (const item of items) {
          await doDelete(item);
        }
        exitMultiSelect();
        loadDirectory(serverUrl, apiToken, currentPath);
      },
    });
  };

  // Target directory picker for Move / Copy
  const openPicker = async (mode, items) => {
    setPickerMode(mode);
    setPickerItems(items);
    setDetailItem(null);
    exitMultiSelect();
    setPickerVisible(true);
    setPickerPath(DEFAULT_ROOT);
    await loadPickerFolders(DEFAULT_ROOT);
  };

  const loadPickerFolders = async (path) => {
    setPickerLoading(true);
    try {
      const url = `${serverUrl}/api.php?token=${apiToken}&action=file_list&path=${encodeURIComponent(path)}`;
      const res = await fetch(url);
      const data = await res.json();
      if (data.status === 'success') {
        const folders = (data.items || []).filter(it => it.isFolder);
        setPickerFolders(folders);
        setPickerPath(data.current_path || path);
      }
    } catch (e) {
      console.log('[FilesScreen] picker load error:', e);
    } finally {
      setPickerLoading(false);
    }
  };

  const pickerGoUp = () => {
    if (pickerPath === '/mnt' || pickerPath === DEFAULT_ROOT) return;
    const p = pickerPath.endsWith('/') ? pickerPath.slice(0, -1) : pickerPath;
    const parent = p.substring(0, p.lastIndexOf('/')) || '/mnt';
    loadPickerFolders(parent);
  };

  const confirmPicker = async () => {
    setPickerVisible(false);
    setIsLoadingList(true);
    const action = pickerMode === 'move' ? 'file_move' : 'file_copy';
    let count = 0;
    for (const it of pickerItems) {
      try {
        const url = `${serverUrl}/api.php?token=${apiToken}&action=${action}&source=${encodeURIComponent(it.path)}&target=${encodeURIComponent(pickerPath)}`;
        const res = await fetch(url);
        const json = await res.json();
        if (json.status === 'success') count++;
      } catch (e) {}
    }
    showConfirm({
      type: 'success',
      title: '操作完成',
      message: `已成功将 ${count} 个项目${pickerMode === 'move' ? '移动' : '复制'}至目标目录。`,
      confirmText: '好的',
      showCancel: false,
    });
    loadDirectory(serverUrl, apiToken, currentPath);
  };

  // Server-side archive extract
  const handleExtractArchive = (item) => {
    setDetailItem(null);
    setExtractItem(item);
    setExtractCreateSubfolder(true);
  };

  const confirmExtractArchive = async () => {
    if (!extractItem) return;
    setIsExtracting(true);
    try {
      const url = `${serverUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=file_extract&source=${encodeURIComponent(extractItem.path)}&target=${encodeURIComponent(currentPath)}&create_folder=${extractCreateSubfolder ? 'true' : 'false'}`;
      const res = await fetch(url);
      const resText = await res.text();
      let data = null;
      try {
        data = JSON.parse(resText);
      } catch (parseErr) {
        console.log('[confirmExtractArchive] Response parse error:', resText);
      }

      setIsExtracting(false);

      if (!data) {
        const preview = resText ? (resText.length > 200 ? resText.slice(0, 200) + '...' : resText) : '（服务端返回空内容）';
        showConfirm({
          type: 'danger',
          title: '解压异常',
          message: `服务端未返回有效的 JSON 数据 (HTTP ${res.status || '未知'})。\n\n服务端原始返回：\n${preview}\n\n【排查提示】：请确认 Unraid 服务器上的 /usr/local/emhttp/api.php 已同步替换为最新版本！`,
          confirmText: '知道了',
          showCancel: false,
        });
        return;
      }

      if (data.status === 'success') {
        const targetDesc = data.target || currentPath;
        setExtractItem(null);
        showConfirm({
          type: 'success',
          title: '解压成功',
          message: `已成功在服务端解压 "${extractItem.name}"\n保存至：${targetDesc}`,
          confirmText: '好的',
          showCancel: false,
        });
        loadDirectory(serverUrl, apiToken, currentPath);
      } else {
        showConfirm({
          type: 'danger',
          title: '解压失败',
          message: data.message || '服务端解压失败，请确认服务端环境是否支持对应格式。',
          confirmText: '知道了',
          showCancel: false,
        });
      }
    } catch (e) {
      setIsExtracting(false);
      showConfirm({
        type: 'danger',
        title: '解压异常',
        message: e.message || '网络连接超时或服务器异常',
        confirmText: '知道了',
        showCancel: false,
      });
    }
  };

  // Server-side archive compress (Zip)
  const handleBatchCompress = () => {
    const items = fileList.filter(f => selected.has(f.path));
    if (items.length === 0) return;
    let defaultName = 'Archive.zip';
    if (items.length === 1) {
      defaultName = `${items[0].name}.zip`;
    } else {
      const now = new Date();
      const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
      defaultName = `Archive_${dateStr}.zip`;
    }
    setCompressZipName(defaultName);
    setCompressVisible(true);
  };

  const confirmBatchCompress = async () => {
    const items = fileList.filter(f => selected.has(f.path));
    if (items.length === 0) return;
    const name = compressZipName.trim();
    if (!name) return;

    setIsCompressing(true);
    const cleanBaseUrl = (serverUrl || '').replace(/\/+$/, '');
    const activeCsrf = await ensureCsrfToken(cleanBaseUrl, apiToken);
    const expectedZipName = name.toLowerCase().endsWith('.zip') ? name : `${name}.zip`;

    try {
      const sourcePaths = items.map(it => it.path);
      const csrfQuery = activeCsrf ? `&csrf_token=${encodeURIComponent(activeCsrf)}` : '';

      // Prepare GET query (Unraid emhttp handles GET without POST chunking or FastCGI body drop)
      const getQuery = `token=${encodeURIComponent(apiToken)}${csrfQuery}&action=file_compress&target_dir=${encodeURIComponent(currentPath)}&zip_name=${encodeURIComponent(name)}&sources=${encodeURIComponent(JSON.stringify(sourcePaths))}`;
      let res;
      if (getQuery.length < 3500) {
        // Use apiFetch with 180s timeout so large compress operations don't abort
        res = await apiFetch(`${cleanBaseUrl}/api.php?${getQuery}`, {
          method: 'GET',
          headers: activeCsrf ? { 'X-CSRF-Token': activeCsrf } : {},
        }, 180000, 0);
      } else {
        const postUrl = `${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}${csrfQuery}&action=file_compress`;
        const formBody = [
          `action=file_compress`,
          activeCsrf ? `csrf_token=${encodeURIComponent(activeCsrf)}` : '',
          `target_dir=${encodeURIComponent(currentPath)}`,
          `zip_name=${encodeURIComponent(name)}`,
          `sources=${encodeURIComponent(JSON.stringify(sourcePaths))}`,
        ].filter(Boolean).join('&');

        res = await apiFetch(postUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
            'X-API-Token': apiToken,
            ...(activeCsrf ? { 'X-CSRF-Token': activeCsrf } : {}),
          },
          body: formBody,
        }, 180000, 0);
      }

      const resText = await res.text();
      let data = null;
      try {
        data = JSON.parse(resText);
      } catch (parseErr) {
        console.log('[confirmBatchCompress] Response parse error:', resText);
      }

      setIsCompressing(false);

      if (!data) {
        // Recovery check: did the zip get created on server despite truncated HTTP response?
        try {
          const checkList = await apiFetchJson(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=file_list&path=${encodeURIComponent(currentPath)}&_t=${Date.now()}`, {}, 6000, 0);
          if (checkList && checkList.items && checkList.items.some(it => it.name === expectedZipName)) {
            setCompressVisible(false);
            exitMultiSelect();
            showConfirm({
              type: 'success',
              title: '打包完成',
              message: `已成功在服务端生成压缩包：\n"${expectedZipName}"`,
              confirmText: '好的',
              showCancel: false,
            });
            loadDirectory(serverUrl, apiToken, currentPath);
            return;
          }
        } catch (_) {}

        const preview = resText ? (resText.length > 200 ? resText.slice(0, 200) + '...' : resText) : '（服务端返回空内容）';
        showConfirm({
          type: 'danger',
          title: '压缩打包异常',
          message: `服务端未返回有效的 JSON 数据 (HTTP ${res?.status || '未知'})。\n\n服务端原始返回：\n${preview}`,
          confirmText: '知道了',
          showCancel: false,
        });
        return;
      }

      if (data.status === 'success') {
        setCompressVisible(false);
        exitMultiSelect();
        showConfirm({
          type: 'success',
          title: '打包完成',
          message: `已成功在服务端生成压缩包：\n"${data.zip_name || name}"`,
          confirmText: '好的',
          showCancel: false,
        });
        loadDirectory(serverUrl, apiToken, currentPath);
      } else {
        showConfirm({
          type: 'danger',
          title: '打包失败',
          message: data.message || '服务端打包失败，请检查磁盘空间或写入权限。',
          confirmText: '知道了',
          showCancel: false,
        });
      }
    } catch (e) {
      setIsCompressing(false);
      // Recovery check: did the zip get created on server before connection timeout/abort?
      try {
        const checkList = await apiFetchJson(`${cleanBaseUrl}/api.php?token=${encodeURIComponent(apiToken)}&action=file_list&path=${encodeURIComponent(currentPath)}&_t=${Date.now()}`, {}, 6000, 0);
        if (checkList && checkList.items && checkList.items.some(it => it.name === expectedZipName)) {
          setCompressVisible(false);
          exitMultiSelect();
          showConfirm({
            type: 'success',
            title: '打包完成',
            message: `压缩包已在服务端生成完毕：\n"${expectedZipName}"`,
            confirmText: '好的',
            showCancel: false,
          });
          loadDirectory(serverUrl, apiToken, currentPath);
          return;
        }
      } catch (_) {}

      showConfirm({
        type: 'danger',
        title: '打包异常',
        message: e.message || '网络连接超时或服务器异常',
        confirmText: '知道了',
        showCancel: false,
      });
    }
  };

  // Hardware back button navigation (only active when Files tab is focused)
  useFocusEffect(
    useCallback(() => {
      const onBackPress = () => {
        if (extractItem) { if (!isExtracting) setExtractItem(null); return true; }
        if (compressVisible) { if (!isCompressing) setCompressVisible(false); return true; }
        if (previewItem) { setPreviewItem(null); return true; }
        if (multiSelect) { exitMultiSelect(); return true; }
        if (pickerVisible) { setPickerVisible(false); return true; }
        if (renameItem) { setRenameItem(null); return true; }
        if (detailItem) { setDetailItem(null); return true; }
        if (isConfigured && !isAtRoot) { goBack(); return true; }
        return false;
      };
      const subscription = BackHandler.addEventListener('hardwareBackPress', onBackPress);
      return () => subscription.remove();
    }, [isConfigured, isAtRoot, goBack, previewItem, multiSelect, pickerVisible, renameItem, detailItem, extractItem, isExtracting, compressVisible, isCompressing])
  );

  // Header configuration
  useLayoutEffect(() => {
    if (!isConfigured) {
      navigation.setOptions({ title: 'Unraid 文件库', headerLeft: null, headerRight: null });
      return;
    }

    const pathSegments = currentPath.split('/').filter(Boolean);
    const titleName = isAtRoot ? '根共享库 (/mnt/user)' : decodeURIComponent(pathSegments[pathSegments.length - 1] || '文件');

    if (multiSelect) {
      navigation.setOptions({
        title: `已选 ${selected.size} 项`,
        headerLeft: () => (
          <TouchableOpacity onPress={exitMultiSelect} style={styles.headerBtnLeft}>
            <X color={colors.textStrong} size={24} />
          </TouchableOpacity>
        ),
        headerRight: null,
      });
      return;
    }

    navigation.setOptions({
      title: titleName,
      headerLeft: () => (
        !isAtRoot ? (
          <TouchableOpacity onPress={goBack} style={styles.headerBtnLeft}>
            <ChevronLeft color={colors.textStrong} size={28} />
          </TouchableOpacity>
        ) : null
      ),
      headerRight: () => (
        <View style={styles.headerBtnGroupRight}>
          <TouchableOpacity onPress={() => setIsTransferVisible(true)} style={styles.transferIconBtn}>
            <ArrowDownUp color={colors.accent} size={20} />
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setIsMenuVisible(true)} style={{ marginLeft: 16 }}>
            <Plus color={colors.textStrong} size={28} />
          </TouchableOpacity>
        </View>
      ),
    });
  }, [navigation, isConfigured, currentPath, isAtRoot, goBack, multiSelect, selected.size, colors, styles]);

  // 文件：背景列表（仅按排序规则排列，绝不随搜索词过滤，保持背景完整下潜）
  const backgroundFiles = useMemo(() => {
    let list = [...fileList];
    list.sort((a, b) => {
      if (a.isFolder && !b.isFolder) return -1;
      if (!a.isFolder && b.isFolder) return 1;
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'size') return (b.size || 0) - (a.size || 0);
      if (sortBy === 'date') return (b.mtime || '').localeCompare(a.mtime || '');
      return 0;
    });
    return list;
  }, [fileList, sortBy]);
  const filteredFiles = backgroundFiles; // 防御性兜底别名，避免多选操作抛出未定义异常

  // 文件：前置悬浮搜索结果列表
  const searchedFiles = useMemo(() => {
    let list = [...fileList];
    if ((searchQuery || '').trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(f => f.name.toLowerCase().includes(q));
    }
    list.sort((a, b) => {
      if (a.isFolder && !b.isFolder) return -1;
      if (!a.isFolder && b.isFolder) return 1;
      if (sortBy === 'name') return a.name.localeCompare(b.name);
      if (sortBy === 'size') return (b.size || 0) - (a.size || 0);
      if (sortBy === 'date') return (b.mtime || '').localeCompare(a.mtime || '');
      return 0;
    });
    return list;
  }, [fileList, searchQuery, sortBy]);

  const activeTransferCount = useMemo(() => transfers.filter(t => t.status === 'transferring' || t.status === 'pending').length, [transfers]);

  // If checking authentication
  if (checkingAuth) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  // If Unraid not configured in settings
  if (!isConfigured) {
    return (
      <View style={styles.center}>
        <View style={styles.setupCard}>
          <Server color={colors.accent} size={52} style={{ alignSelf: 'center', marginBottom: 16 }} />
          <Text style={styles.setupTitle}>未连接 Unraid 服务器</Text>
          <Text style={styles.setupSub}>
            文件管理直接接入 Unraid 统一 API 核心，无需搭建繁琐的 WebDAV 服务。请先在「设置」页配置服务器地址与 API Token。
          </Text>
          <TouchableOpacity
            style={styles.saveBtn}
            onPress={() => navigation.navigate('设置')}
          >
            <Settings color="#ffffff" size={18} style={{ marginRight: 8 }} />
            <Text style={styles.saveBtnText}>前往设置连接</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const pathSegments = currentPath.split('/').filter(Boolean);
  const currentFolderTitle = isAtRoot ? '根共享库 (/mnt/user)' : decodeURIComponent(pathSegments[pathSegments.length - 1] || '文件');

  const renderFileRow = (item, index) => {
    const sel = isSelected(item.path);
    return (
      <TouchableOpacity
        key={item.path || index}
        style={[styles.fileRow, sel && styles.fileRowSelected]}
        onPress={() => handleFileClick(item)}
        onLongPress={() => handleLongPress(item)}
        delayLongPress={350}
        activeOpacity={0.7}
      >
        <View style={styles.fileIconBox}>
          {item.isFolder ? (
            <Folder color={colors.accent} size={24} fill="rgba(59, 130, 246, 0.2)" />
          ) : isArchiveFile(item.name) ? (
            <Archive color={colors.green} size={24} />
          ) : (
            <File color={colors.sub} size={24} />
          )}
        </View>

        <View style={styles.fileInfo}>
          <Text style={styles.fileName} numberOfLines={1}>{item.name}</Text>
          <View style={styles.fileMetaRow}>
            <Text style={styles.fileSize}>
              {item.isFolder ? '文件夹' : formatBytes(item.size)}
            </Text>
            {item.mtime ? <Text style={styles.fileDate}>{item.mtime}</Text> : null}
          </View>
        </View>

        {multiSelect && (
          <TouchableOpacity
            style={styles.checkbox}
            onPress={() => toggleSelect(item)}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 4 }}
          >
            {sel ? (
              <CheckCircle color={colors.accent} size={24} />
            ) : (
              <Circle color={colors.muted} size={24} />
            )}
          </TouchableOpacity>
        )}
      </TouchableOpacity>
    );
  };

  return (
    <View style={styles.fileContainer}>
      {/* 0. 顶部状态栏氛围渐变过渡层 */}
      <View style={[styles.topGradientFade, isSearchFocused && { opacity: 0 }]} pointerEvents="none">
        <Svg height={STATUS_BAR_HEIGHT} width="100%" pointerEvents="none">
          <Defs>
            <LinearGradient id="topAtmosphereFiles" x1="0" y1="0" x2="0" y2="1">
              <Stop offset="0" stopColor={colors.bg} stopOpacity="1" />
              <Stop offset="0.65" stopColor={colors.bg} stopOpacity="0.85" />
              <Stop offset="0.88" stopColor={colors.bg} stopOpacity="0.35" />
              <Stop offset="1" stopColor={colors.bg} stopOpacity="0" />
            </LinearGradient>
          </Defs>
          <Rect x="0" y="0" width="100%" height={STATUS_BAR_HEIGHT} fill="url(#topAtmosphereFiles)" />
        </Svg>
      </View>

      {/* 1. 主页面内容 (搜索激活时整体平滑下沉 translateY: 0 -> 24, scale: 1 -> 0.96) */}
      <Animated.View
        style={{
          flex: 1,
          transform: [
            { translateY: pageSinkTranslateY },
            { scale: pageSinkScale },
          ],
        }}
        pointerEvents={isSearchFocused ? 'none' : 'auto'}
      >
        <ScrollView
          style={styles.mainScrollView}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          nestedScrollEnabled={true}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={onRefresh}
              tintColor={colors.accent}
              colors={[colors.accent]}
            />
          }
        >
          {/* 顶部大标题与操作按键 */}
          <View style={styles.topHeaderSection}>
            <View style={styles.topNavHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 10 }}>
                {!isAtRoot && (
                  <TouchableOpacity
                    onPress={goBack}
                    style={styles.navBackBtn}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <ChevronLeft color={colors.textStrong} size={22} />
                  </TouchableOpacity>
                )}
                <View style={{ flex: 1 }}>
                  <Text style={styles.navScreenTitle}>文件管理</Text>
                  <Text style={styles.navScreenSub} numberOfLines={1}>
                    {isAtRoot ? 'Unraid 根共享库 (/mnt/user)' : currentFolderTitle}
                  </Text>
                </View>
              </View>

              {/* 右上角：传输任务中心 + 新建按钮 */}
              <View style={styles.topNavActions}>
                <TouchableOpacity
                  onPress={() => setIsTransferVisible(true)}
                  style={styles.topActionBtn}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  accessibilityLabel="传输任务中心"
                >
                  <ArrowDownUp color={colors.accent} size={18} />
                  {activeTransferCount > 0 && (
                    <View style={styles.transferBadge}>
                      <Text style={styles.transferBadgeText}>{activeTransferCount}</Text>
                    </View>
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => setIsMenuVisible(true)}
                  style={[styles.topActionBtn, { marginLeft: 8 }]}
                  hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
                  accessibilityLabel="新建与上传"
                >
                  <Plus color={colors.textStrong} size={20} />
                </TouchableOpacity>
              </View>
            </View>
          </View>

          {/* 常规状态下的搜索岛与停泊舱 */}
          <View style={styles.stickyIslandWrapper}>
            <View style={styles.searchSection}>
              {isSearchFocused ? (
                <View style={[styles.searchDockPlaceholder, { marginBottom: 0 }]}>
                  <Sparkles size={14} color={colors.accent} style={{ marginRight: 6 }} />
                  <Text style={styles.searchDockPlaceholderText}>
                    文件与路径检索中 · 键入以即时定位
                  </Text>
                </View>
              ) : (
                <TouchableOpacity
                  activeOpacity={0.85}
                  style={styles.islandSearchRow}
                  onPress={handleFocusSearch}
                  disabled={isSearchFocused}
                >
                  <View style={styles.searchBox}>
                    <Search color={colors.sub} size={15} style={{ marginRight: 8 }} />
                    <Text style={{ fontSize: 13, color: colors.muted, flex: 1 }}>
                      搜索当前目录...
                    </Text>
                  </View>

                  <TouchableOpacity
                    style={styles.sortToggleBtn}
                    onPress={() => {
                      const modes = ['name', 'date', 'size'];
                      const next = modes[(modes.indexOf(sortBy) + 1) % modes.length];
                      setSortBy(next);
                    }}
                    activeOpacity={0.7}
                  >
                    <Text style={styles.sortToggleText}>
                      {sortBy === 'name' ? '按名称' : sortBy === 'date' ? '按时间' : '按大小'}
                    </Text>
                  </TouchableOpacity>
                </TouchableOpacity>
              )}
            </View>
          </View>

          {/* 文件条目列表 */}
          <View style={[styles.cardsListSection, multiSelect && { paddingBottom: 220 }]}>
            {isLoadingList && !isRefreshing ? (
              <View style={styles.listCenter}>
                <ActivityIndicator size="large" color={colors.accent} />
                <Text style={[styles.emptyText, { marginTop: 12 }]}>正在加载文件列表...</Text>
              </View>
            ) : backgroundFiles.length === 0 ? (
              <View style={styles.listCenter}>
                <FolderOpen color={colors.muted} size={48} style={{ marginBottom: 12 }} />
                <Text style={styles.emptyText}>当前目录无内容，下拉可刷新</Text>
              </View>
            ) : (
              backgroundFiles.map(renderFileRow)
            )}
          </View>
        </ScrollView>
      </Animated.View>

      {/* 2. 搜索聚焦时的全屏模糊沉降遮罩 (让图中框起来的部分整体大幅下沉并深度模糊) */}
      {isSearchFocused && (
        <Animated.View
          style={[
            StyleSheet.absoluteFill,
            {
              zIndex: 120,
              opacity: backdropOpacity,
            },
          ]}
        >
          <BlurView
            intensity={Platform.OS === 'android' ? 45 : 55}
            tint={isDark ? 'dark' : 'light'}
            style={StyleSheet.absoluteFill}
          />
          <View
            style={[
              StyleSheet.absoluteFill,
              { backgroundColor: isDark ? 'rgba(15, 23, 42, 0.65)' : 'rgba(240, 244, 248, 0.72)' },
            ]}
          />
          <Pressable style={StyleSheet.absoluteFill} onPress={handleExitSearch} />
        </Animated.View>
      )}

      {/* 3. 搜索聚焦时从原位平滑浮升置顶的光效搜索岛 (保持图三的精致光效，彻底杜绝闪现) */}
      {isSearchFocused && (
        <Animated.View
          style={[
            styles.floatingSearchIsland,
            {
              top: STATUS_BAR_HEIGHT + 10,
              opacity: searchIslandOpacity,
              transform: [{ translateY: searchIslandTranslateY }],
            },
          ]}
        >
          <View style={styles.floatingSearchGlowCard}>
            <Search size={16} color={colors.accent} style={{ marginRight: 8 }} />
            <TextInput
              ref={focusedSearchInputRef}
              style={styles.floatingSearchInput}
              placeholder="搜索当前目录..."
              placeholderTextColor={colors.muted}
              value={searchQuery}
              onChangeText={setSearchQuery}
              autoCapitalize="none"
              autoCorrect={false}
              autoFocus={true}
            />
            {searchQuery ? (
              <TouchableOpacity
                onPress={() => setSearchQuery('')}
                hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                style={{ padding: 4 }}
              >
                <X size={15} color={colors.sub} />
              </TouchableOpacity>
            ) : null}
            <TouchableOpacity
              style={styles.floatingCancelBtn}
              onPress={handleExitSearch}
              activeOpacity={0.7}
            >
              <Text style={styles.floatingCancelText}>取消</Text>
            </TouchableOpacity>
          </View>
        </Animated.View>
      )}

      {/* 4. 搜索结果在搜索框正下方展示 (仅在有输入内容时渲染，无输入时展现图中框选的下沉模糊背景) */}
      {isSearchFocused && hasSearchQuery && (
        <Animated.View
          style={[
            styles.floatingSearchResultsArea,
            {
              top: STATUS_BAR_HEIGHT + 66,
              opacity: searchResultsOpacity,
              transform: [
                {
                  translateY: searchAnim.interpolate({
                    inputRange: [0, 1],
                    outputRange: [16, 0],
                  }),
                },
              ],
            },
          ]}
        >
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 6, paddingBottom: 160 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator={false}
          >
            {searchedFiles.length > 0 ? (
              searchedFiles.map(renderFileRow)
            ) : (
              <View style={styles.searchEmptyCard}>
                <Search size={32} color={colors.muted} style={{ marginBottom: 8 }} />
                <Text style={styles.searchEmptyTitle}>未找到相关文件</Text>
                <Text style={styles.searchEmptySub}>换个文件或目录名试试看吧</Text>
              </View>
            )}
          </ScrollView>
        </Animated.View>
      )}

      {/* 悬浮多选操作栏 (浮动在全局 Dock 栏上方，杜绝被遮挡) */}
      {multiSelect && (
        <View style={styles.bottomBarWrapper} pointerEvents="box-none">
          <GlassView
            border={true}
            borderRadius={22}
            style={styles.bottomBarContainer}
          >
            <View style={styles.bottomBarTop}>
              <View style={styles.bottomBarCountBadge}>
                <Text style={styles.bottomBarCount}>已选 {selected.size} 项</Text>
              </View>
              <View style={styles.bottomBarTopActions}>
                <TouchableOpacity
                  onPress={toggleSelectAll}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  activeOpacity={0.7}
                >
                  <Text style={styles.bottomBarSelectAll}>
                    {selected.size === filteredFiles.length ? '取消全选' : '全选'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={exitMultiSelect}
                  hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  activeOpacity={0.7}
                  style={styles.bottomBarExitBtn}
                >
                  <Text style={styles.bottomBarExitText}>退出</Text>
                </TouchableOpacity>
              </View>
            </View>

            <View style={styles.bottomBarDivider} />

            <View style={styles.bottomBarBtns}>
              <TouchableOpacity style={styles.bottomBarBtn} onPress={handleBatchDownload} activeOpacity={0.7}>
                <Download color={colors.accent} size={20} />
                <Text style={styles.bottomBarBtnText}>下载</Text>
              </TouchableOpacity>

              <TouchableOpacity style={styles.bottomBarBtn} onPress={handleBatchDelete} activeOpacity={0.7}>
                <Trash2 color={colors.red} size={20} />
                <Text style={[styles.bottomBarBtnText, { color: colors.red }]}>删除</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.bottomBarBtn}
                onPress={() => openPicker('move', fileList.filter(f => selected.has(f.path)))}
                activeOpacity={0.7}
              >
                <MoveRight color={colors.accent} size={20} />
                <Text style={styles.bottomBarBtnText}>移动</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.bottomBarBtn}
                onPress={() => openPicker('copy', fileList.filter(f => selected.has(f.path)))}
                activeOpacity={0.7}
              >
                <Copy color={colors.accent} size={20} />
                <Text style={styles.bottomBarBtnText}>复制</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.bottomBarBtn}
                onPress={handleBatchCompress}
                activeOpacity={0.7}
              >
                <Archive color={colors.green} size={20} />
                <Text style={[styles.bottomBarBtnText, { color: colors.green }]}>压缩</Text>
              </TouchableOpacity>

              {selected.size === 1 && (
                <TouchableOpacity
                  style={styles.bottomBarBtn}
                  onPress={() => {
                    const target = fileList.find(f => selected.has(f.path));
                    exitMultiSelect();
                    setDetailItem(target);
                  }}
                  activeOpacity={0.7}
                >
                  <Info color={colors.amber} size={20} />
                  <Text style={styles.bottomBarBtnText}>详情</Text>
                </TouchableOpacity>
              )}
            </View>
          </GlassView>
        </View>
      )}

      {/* Modernized File Previewer */}
      {previewItem && (
        <FilePreviewer
          item={previewItem}
          serverUrl={serverUrl}
          apiToken={apiToken}
          getDirectUrl={getDirectUrl}
          onClose={() => setPreviewItem(null)}
          onDownload={handleDownload}
        />
      )}

      {/* 现代化悬浮新建操作菜单 (FloatingActionMenu) - 全局原生 Modal 且 statusBarTranslucent 保证坐标与状态栏 100% 贴合 */}
      <Modal
        visible={isMenuVisible}
        transparent={true}
        statusBarTranslucent={true}
        animationType="fade"
        onRequestClose={() => setIsMenuVisible(false)}
      >
        <View style={styles.menuOverlayContainer}>
          <Pressable style={styles.menuBackdrop} onPress={() => setIsMenuVisible(false)} />
          <View style={styles.dropdownMenu}>
            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setIsMenuVisible(false);
                handleUpload();
              }}
              activeOpacity={0.7}
            >
              <View style={[styles.menuItemIconBox, { backgroundColor: 'rgba(56, 189, 248, 0.15)' }]}>
                <UploadCloud color={colors.accent} size={18} />
              </View>
              <Text style={styles.menuText}>上传文件</Text>
            </TouchableOpacity>

            <View style={styles.menuDivider} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setIsMenuVisible(false);
                setNewFolderName('');
                setMkdirVisible(true);
              }}
              activeOpacity={0.7}
            >
              <View style={[styles.menuItemIconBox, { backgroundColor: 'rgba(16, 185, 129, 0.15)' }]}>
                <FolderPlus color={colors.green} size={18} />
              </View>
              <Text style={styles.menuText}>新建文件夹</Text>
            </TouchableOpacity>

            <View style={styles.menuDivider} />

            <TouchableOpacity
              style={styles.menuItem}
              onPress={() => {
                setIsMenuVisible(false);
                onRefresh();
              }}
              activeOpacity={0.7}
            >
              <View style={[styles.menuItemIconBox, { backgroundColor: 'rgba(168, 85, 247, 0.15)' }]}>
                <RefreshCw color="#a855f7" size={17} />
              </View>
              <Text style={styles.menuText}>刷新目录</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Create Folder Modal */}
      <Modal visible={mkdirVisible} transparent animationType="fade" onRequestClose={() => setMkdirVisible(false)}>
        <KeyboardAvoidingView style={styles.dialogOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setMkdirVisible(false)} />
          <View style={styles.dialogCard}>
            <View style={[styles.dialogIconBadge, { backgroundColor: 'rgba(59, 130, 246, 0.12)' }]}>
              <FolderPlus color={colors.accent} size={28} />
            </View>
            <Text style={styles.dialogTitle}>新建文件夹</Text>
            <Text style={styles.dialogSub}>在当前路径下创建一个新的子目录</Text>
            <TextInput
              style={styles.dialogInput}
              value={newFolderName}
              onChangeText={setNewFolderName}
              autoFocus
              placeholder="请输入文件夹名称"
              placeholderTextColor={colors.muted}
            />
            <View style={styles.dialogActions}>
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogCancelBtn]} onPress={() => setMkdirVisible(false)}>
                <Text style={styles.dialogCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogConfirmBtn]} onPress={confirmCreateFolder}>
                <Text style={styles.dialogConfirmText}>创建</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Rename Modal */}
      <Modal visible={!!renameItem} transparent animationType="fade" onRequestClose={() => setRenameItem(null)}>
        <KeyboardAvoidingView style={styles.dialogOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => setRenameItem(null)} />
          <View style={styles.dialogCard}>
            <View style={[styles.dialogIconBadge, { backgroundColor: 'rgba(245, 158, 11, 0.12)' }]}>
              <Pencil color={colors.amber} size={26} />
            </View>
            <Text style={styles.dialogTitle}>重命名</Text>
            <Text style={styles.dialogSub}>修改文件或文件夹的名称</Text>
            <TextInput
              style={styles.dialogInput}
              value={renameValue}
              onChangeText={setRenameValue}
              autoFocus
              selectTextOnFocus
              placeholder="输入新名称"
              placeholderTextColor={colors.muted}
            />
            <View style={styles.dialogActions}>
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogCancelBtn]} onPress={() => setRenameItem(null)}>
                <Text style={styles.dialogCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.dialogBtn, styles.dialogConfirmBtn]} onPress={confirmRename}>
                <Text style={styles.dialogConfirmText}>保存</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Item Details Sheet */}
      <Modal visible={!!detailItem} transparent animationType="fade" onRequestClose={() => setDetailItem(null)}>
        <Pressable style={styles.modalOverlay} onPress={() => setDetailItem(null)}>
          <View style={styles.actionSheet}>
            <View style={styles.sheetGrabPill} />
            <View style={styles.detailHeader}>
              <View style={[styles.detailIconBadge, {
                backgroundColor: detailItem?.isFolder ? 'rgba(59, 130, 246, 0.12)' : isArchiveFile(detailItem?.name) ? 'rgba(16, 185, 129, 0.12)' : 'rgba(156, 163, 175, 0.12)'
              }]}>
                {detailItem?.isFolder ? (
                  <Folder color={colors.accent} size={30} />
                ) : isArchiveFile(detailItem?.name) ? (
                  <Archive color={colors.green} size={30} />
                ) : (
                  <File color={colors.sub} size={30} />
                )}
              </View>
              <Text style={styles.detailName} numberOfLines={2}>{detailItem?.name}</Text>
            </View>

            <View style={styles.detailRows}>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>类型</Text>
                <Text style={styles.detailValue}>
                  {detailItem?.isFolder ? '文件夹' : isArchiveFile(detailItem?.name) ? '压缩归档文件' : '文件'}
                </Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>大小</Text>
                <Text style={styles.detailValue}>{detailItem?.isFolder ? '-' : formatBytes(detailItem?.size)}</Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>修改时间</Text>
                <Text style={styles.detailValue}>{detailItem?.mtime || '未知'}</Text>
              </View>
              <View style={styles.detailRow}>
                <Text style={styles.detailLabel}>完整路径</Text>
                <Text style={styles.detailValue} numberOfLines={1}>{detailItem?.path}</Text>
              </View>
            </View>

            <View style={{ flexDirection: 'row', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
              {isArchiveFile(detailItem?.name) && (
                <TouchableOpacity
                  style={[styles.detailActionBtn, { backgroundColor: 'rgba(16, 185, 129, 0.12)', flex: 1, minWidth: '45%' }]}
                  onPress={() => {
                    const it = detailItem;
                    setDetailItem(null);
                    handleExtractArchive(it);
                  }}
                >
                  <Archive color={colors.green} size={18} style={{ marginRight: 6 }} />
                  <Text style={[styles.detailActionText, { color: colors.green }]}>服务端解压</Text>
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={[styles.detailActionBtn, isArchiveFile(detailItem?.name) ? { flex: 1, minWidth: '45%' } : {}]}
                onPress={() => {
                  const it = detailItem;
                  setDetailItem(null);
                  setRenameItem(it);
                  setRenameValue(it.name);
                }}
              >
                <Pencil color={colors.accent} size={18} style={{ marginRight: 6 }} />
                <Text style={styles.detailActionText}>重命名</Text>
              </TouchableOpacity>

              {!detailItem?.isFolder && (
                <TouchableOpacity
                  style={[styles.detailActionBtn, isArchiveFile(detailItem?.name) ? { flex: 1, minWidth: '45%' } : {}]}
                  onPress={() => {
                    const it = detailItem;
                    setDetailItem(null);
                    handleDownload(it);
                  }}
                >
                  <Download color={colors.accent} size={18} style={{ marginRight: 6 }} />
                  <Text style={styles.detailActionText}>下载</Text>
                </TouchableOpacity>
              )}

              <TouchableOpacity
                style={[styles.detailActionBtn, { backgroundColor: 'rgba(239, 68, 68, 0.12)' }, isArchiveFile(detailItem?.name) ? { flex: 1, minWidth: '45%' } : {}]}
                onPress={() => handleDelete(detailItem)}
              >
                <Trash2 color={colors.red} size={18} style={{ marginRight: 6 }} />
                <Text style={[styles.detailActionText, { color: colors.red }]}>删除</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity style={styles.actionSheetCancel} onPress={() => setDetailItem(null)}>
              <Text style={styles.actionSheetCancelText}>关闭</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Modal>

      {/* Server-side Archive Extract Modal */}
      <Modal visible={!!extractItem} transparent animationType="fade" onRequestClose={() => !isExtracting && setExtractItem(null)}>
        <KeyboardAvoidingView style={styles.dialogOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => !isExtracting && setExtractItem(null)} />
          <View style={styles.dialogCard}>
            <View style={[styles.dialogIconBadge, { backgroundColor: 'rgba(16, 185, 129, 0.12)' }]}>
              <Archive color={colors.green} size={28} />
            </View>
            <Text style={styles.dialogTitle}>服务端在线解压</Text>
            <Text style={styles.dialogSub}>由 Unraid 服务器原生极速解压，无需耗费手机流量</Text>

            <View style={{ backgroundColor: colors.surface, padding: 12, borderRadius: 10, marginVertical: 12, width: '100%' }}>
              <Text style={{ fontSize: 13, color: colors.sub, marginBottom: 4 }}>待解压归档：</Text>
              <Text style={{ fontSize: 14, color: colors.textStrong, fontWeight: '600' }} numberOfLines={1}>{extractItem?.name}</Text>
              <Text style={{ fontSize: 13, color: colors.sub, marginTop: 8, marginBottom: 4 }}>解压目标目录：</Text>
              <Text style={{ fontSize: 13, color: colors.accent }} numberOfLines={1}>{currentPath}</Text>
            </View>

            {/* Subfolder switch */}
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', marginVertical: 8, width: '100%' }}
              onPress={() => setExtractCreateSubfolder(!extractCreateSubfolder)}
              disabled={isExtracting}
            >
              <View style={{
                width: 22,
                height: 22,
                borderRadius: 5,
                borderWidth: 1.5,
                borderColor: extractCreateSubfolder ? colors.accent : colors.muted,
                backgroundColor: extractCreateSubfolder ? colors.accent : 'transparent',
                justifyContent: 'center',
                alignItems: 'center',
                marginRight: 8,
              }}>
                {extractCreateSubfolder && <Check color="#fff" size={14} />}
              </View>
              <Text style={{ fontSize: 14, color: colors.textStrong }}>解压至新建同名子文件夹</Text>
            </TouchableOpacity>

            <View style={styles.dialogActions}>
              <TouchableOpacity
                style={[styles.dialogBtn, styles.dialogCancelBtn]}
                onPress={() => setExtractItem(null)}
                disabled={isExtracting}
              >
                <Text style={styles.dialogCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.dialogBtn, { backgroundColor: colors.green }]}
                onPress={confirmExtractArchive}
                disabled={isExtracting}
              >
                {isExtracting ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={styles.dialogConfirmText}>立即解压</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Server-side Archive Compress Modal */}
      <Modal visible={compressVisible} transparent animationType="fade" onRequestClose={() => !isCompressing && setCompressVisible(false)}>
        <KeyboardAvoidingView style={styles.dialogOverlay} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => !isCompressing && setCompressVisible(false)} />
          <View style={styles.dialogCard}>
            <View style={[styles.dialogIconBadge, { backgroundColor: 'rgba(59, 130, 246, 0.12)' }]}>
              <Archive color={colors.accent} size={28} />
            </View>
            <Text style={styles.dialogTitle}>服务端打包压缩 (Zip)</Text>
            <Text style={styles.dialogSub}>已选 {selected.size} 个项目，将在 Unraid 服务器直接打包</Text>

            <TextInput
              style={[styles.dialogInput, { marginTop: 12 }]}
              value={compressZipName}
              onChangeText={setCompressZipName}
              placeholder="请输入压缩包文件名 (如 archive.zip)"
              placeholderTextColor={colors.muted}
              editable={!isCompressing}
            />

            <View style={styles.dialogActions}>
              <TouchableOpacity
                style={[styles.dialogBtn, styles.dialogCancelBtn]}
                onPress={() => setCompressVisible(false)}
                disabled={isCompressing}
              >
                <Text style={styles.dialogCancelText}>取消</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.dialogBtn, styles.dialogConfirmBtn]}
                onPress={confirmBatchCompress}
                disabled={isCompressing}
              >
                {isCompressing ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Text style={styles.dialogConfirmText}>开始打包</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Target Directory Picker (Move / Copy) */}
      <Modal visible={pickerVisible} animationType="slide" onRequestClose={() => setPickerVisible(false)}>
        <View style={styles.pickerContainer}>
          <View style={styles.pickerHeader}>
            <TouchableOpacity onPress={pickerGoUp} style={styles.pickerUpBtn}>
              <ArrowUp color={colors.textStrong} size={22} />
              <Text style={styles.pickerUpText}>上级</Text>
            </TouchableOpacity>
            <Text style={styles.pickerTitle}>{pickerMode === 'move' ? '移动到' : '复制到'}：</Text>
            <TouchableOpacity onPress={() => setPickerVisible(false)}>
              <X color={colors.textStrong} size={22} />
            </TouchableOpacity>
          </View>
          <Text style={styles.pickerPath} numberOfLines={1}>{pickerPath}</Text>
          {pickerLoading ? (
            <View style={styles.listCenter}><ActivityIndicator size="large" color={colors.accent} /></View>
          ) : (
            <ScrollView contentContainerStyle={styles.pickerList}>
              <TouchableOpacity style={styles.pickerRow} onPress={pickerGoUp}>
                <FolderOpen color={colors.accent} size={20} />
                <Text style={styles.pickerFolderName}>返回上一级</Text>
              </TouchableOpacity>
              {pickerFolders.length === 0 ? (
                <View style={styles.listCenter}><Text style={styles.emptyText}>无子文件夹</Text></View>
              ) : (
                pickerFolders.map((folder, index) => (
                  <TouchableOpacity key={index} style={styles.pickerRow} onPress={() => loadPickerFolders(folder.path)}>
                    <Folder color={colors.accent} size={20} />
                    <Text style={styles.pickerFolderName} numberOfLines={1}>{folder.name}</Text>
                  </TouchableOpacity>
                ))
              )}
            </ScrollView>
          )}
          <View style={styles.pickerFooter}>
            <TouchableOpacity style={styles.pickerConfirmBtn} onPress={confirmPicker} disabled={pickerLoading}>
              <Text style={styles.pickerConfirmText}>确认{pickerMode === 'move' ? '移动' : '复制'}到此目录</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Advanced Transfer Task Center */}
      <Modal visible={isTransferVisible} animationType="slide" onRequestClose={() => setIsTransferVisible(false)}>
        <View style={styles.transferModal}>
          <View style={styles.transferHeader}>
            <Text style={styles.transferTitle}>传输任务中心</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              {transfers.some(t => t.status === 'success') && (
                <TouchableOpacity onPress={clearCompletedTransfers}>
                  <Text style={[styles.closeText, { color: colors.sub, fontSize: 13 }]}>清空已完成</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity onPress={() => setIsTransferVisible(false)}>
                <Text style={styles.closeText}>关闭</Text>
              </TouchableOpacity>
            </View>
          </View>

          <ScrollView contentContainerStyle={styles.transferContent}>
            {transfers.length === 0 ? (
              <View style={[styles.listCenter, { marginTop: 100 }]}>
                <ArrowDownUp color={colors.divider} size={54} style={{ marginBottom: 16 }} />
                <Text style={styles.emptyText}>暂无传输任务记录</Text>
              </View>
            ) : (
              transfers.map((item) => {
                const isRunning = item.status === 'running';
                const isPaused = item.status === 'paused';
                const isSuccess = item.status === 'success';
                const isError = item.status === 'error';

                return (
                  <View key={item.id} style={styles.transferRow}>
                    {/* Top Row: Icon + Name & Status Tag + Top-Right Actions */}
                    <View style={styles.transferTopRow}>
                      <View style={[
                        styles.transferIconBox,
                        {
                          backgroundColor: isSuccess
                            ? 'rgba(16, 185, 129, 0.12)'
                            : isError
                            ? 'rgba(239, 68, 68, 0.12)'
                            : isPaused
                            ? 'rgba(245, 158, 11, 0.12)'
                            : 'rgba(59, 130, 246, 0.12)'
                        }
                      ]}>
                        {item.type === '上传' ? (
                          <UploadCloud
                            color={isSuccess ? colors.green : isError ? colors.red : isPaused ? colors.amber : colors.accent}
                            size={20}
                          />
                        ) : (
                          <DownloadCloud
                            color={isSuccess ? colors.green : isError ? colors.red : colors.green}
                            size={20}
                          />
                        )}
                      </View>

                      <View style={styles.transferHeaderContent}>
                        <Text style={styles.transferName} numberOfLines={1}>{item.name}</Text>
                        <View style={styles.transferTagRow}>
                          <View style={[
                            styles.transferStatusTag,
                            {
                              backgroundColor: isSuccess
                                ? 'rgba(16, 185, 129, 0.15)'
                                : isError
                                ? 'rgba(239, 68, 68, 0.15)'
                                : isPaused
                                ? 'rgba(245, 158, 11, 0.15)'
                                : 'rgba(59, 130, 246, 0.15)'
                            }
                          ]}>
                            <Text style={[
                              styles.transferStatusTagText,
                              {
                                color: isSuccess
                                  ? colors.green
                                  : isError
                                  ? colors.red
                                  : isPaused
                                  ? colors.amber
                                  : colors.accent
                              }
                            ]}>
                              {item.type} · {isSuccess ? '已完成' : isError ? '传输失败' : isPaused ? '已暂停' : '传输中'}
                            </Text>
                          </View>
                        </View>
                      </View>

                      {/* Top-Right Optimized Action Buttons: Distinct, Ergonomic, Pill-shaped */}
                      <View style={styles.transferActionGroup}>
                        {item.type === '上传' && isRunning && (
                          <TouchableOpacity
                            style={[styles.transferActionBtn, { backgroundColor: 'rgba(245, 158, 11, 0.14)' }]}
                            onPress={() => pauseUploadTask(item.id)}
                            activeOpacity={0.7}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          >
                            <Pause color={colors.amber} size={15} />
                          </TouchableOpacity>
                        )}

                        {item.type === '上传' && (isPaused || isError) && (
                          <TouchableOpacity
                            style={[styles.transferActionBtn, { backgroundColor: 'rgba(59, 130, 246, 0.14)' }]}
                            onPress={() => resumeUploadTask(item)}
                            activeOpacity={0.7}
                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                          >
                            <Play color={colors.accent} size={15} />
                          </TouchableOpacity>
                        )}

                        <TouchableOpacity
                          style={[styles.transferActionBtn, { backgroundColor: 'rgba(239, 68, 68, 0.12)' }]}
                          onPress={() => deleteTransferRecord(item.id)}
                          activeOpacity={0.7}
                          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                        >
                          <Trash2 color={colors.red} size={15} />
                        </TouchableOpacity>
                      </View>
                    </View>

                    {/* Middle: Full-width Progress Bar */}
                    <View style={styles.transferProgressBar}>
                      <View
                        style={[
                          styles.transferProgressFill,
                          {
                            width: `${Math.max(2, Math.min(100, item.progress || 0))}%`,
                            backgroundColor: isSuccess
                              ? colors.green
                              : isError
                              ? colors.red
                              : isPaused
                              ? colors.amber
                              : colors.accent,
                          }
                        ]}
                      />
                    </View>

                    {/* Bottom: 3 Independent Fixed Anchored Columns (Never shifts/shakes!) */}
                    <View style={styles.transferMetaRow}>
                      {/* Left Anchor: Transferred Size / Total Size */}
                      <View style={styles.transferMetaLeft}>
                        <Text style={[styles.transferSizeText, { color: colors.sub }]} numberOfLines={1}>
                          {item.sizeText || `${formatBytesFixed(item.transferredBytes || 0)} / ${formatBytesFixed(item.totalBytes || item.size || 0)}`}
                        </Text>
                      </View>

                      {/* Center Anchor: Percentage with Tabular Nums */}
                      <View style={styles.transferMetaCenter}>
                        <Text style={[
                          styles.transferPctText,
                          { color: isSuccess ? colors.green : isPaused ? colors.amber : colors.accent }
                        ]}>
                          {item.progress || 0}%
                        </Text>
                      </View>

                      {/* Right Anchor: Fixed Right-Aligned Speed with Tabular Nums */}
                      <View style={styles.transferMetaRight}>
                        <Text style={[
                          styles.transferSpeedText,
                          { color: isRunning ? colors.accent : colors.muted }
                        ]} numberOfLines={1}>
                          {item.speedDisplay || (isRunning ? '计算中...' : isPaused ? '已暂停' : isSuccess ? '完成' : '停止')}
                        </Text>
                      </View>
                    </View>
                  </View>
                );
              })
            )}
          </ScrollView>
        </View>
      </Modal>

      {/* Sleek Modern Confirm & Result Dialog */}
      <ModernConfirmDialog
        visible={confirmDialog.visible}
        type={confirmDialog.type}
        title={confirmDialog.title}
        message={confirmDialog.message}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
        showCancel={confirmDialog.showCancel}
        onConfirm={confirmDialog.onConfirm}
        onCancel={() => setConfirmDialog(prev => ({ ...prev, visible: false }))}
      />
    </View>
  );
}

const createStyles = (colors, isDark) => StyleSheet.create({
  center: { flex: 1, backgroundColor: colors.bg, justifyContent: 'center', padding: 20 },
  setupCard: { backgroundColor: colors.card, borderRadius: 20, padding: 28, elevation: 5 },
  setupTitle: { color: colors.textStrong, fontSize: 20, fontWeight: 'bold', textAlign: 'center', marginBottom: 10 },
  setupSub: { color: colors.sub, fontSize: 14, textAlign: 'center', lineHeight: 22, marginBottom: 24 },
  saveBtn: { backgroundColor: colors.accent, height: 50, borderRadius: 12, flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  saveBtnText: { color: '#ffffff', fontSize: 16, fontWeight: 'bold' },

  headerBtnLeft: { marginLeft: 8, padding: 4 },
  headerBtnGroupRight: { flexDirection: 'row', alignItems: 'center', marginRight: 16 },
  transferIconBtn: { backgroundColor: 'rgba(59, 130, 246, 0.15)', padding: 6, borderRadius: 8, borderWidth: 1, borderColor: 'rgba(59, 130, 246, 0.3)' },

  fileContainer: { flex: 1, backgroundColor: colors.bg },

  // Top Atmospheric Gradient & Sticky Floating Island
  topGradientFade: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    height: STATUS_BAR_HEIGHT,
    zIndex: 10,
  },
  mainScrollView: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
  },
  topHeaderSection: {
    paddingTop: 0,
    paddingHorizontal: 16,
    paddingBottom: 4,
  },
  topNavHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: STATUS_BAR_HEIGHT + 6,
    paddingBottom: 4,
  },
  // Floating Search with Glowing Halo (图3精致光效)
  floatingSearchIsland: {
    position: 'absolute',
    left: 16,
    right: 16,
    zIndex: 150,
  },
  floatingSearchGlowCard: {
    flexDirection: 'row',
    alignItems: 'center',
    height: 48,
    paddingHorizontal: 14,
    borderRadius: 20,
    backgroundColor: isDark ? 'rgba(30, 41, 59, 0.96)' : 'rgba(255, 255, 255, 0.98)',
    borderWidth: 1.5,
    borderColor: isDark ? 'rgba(56, 189, 248, 0.7)' : 'rgba(14, 165, 233, 0.65)',
    shadowColor: colors.accent,
    shadowOffset: { width: 0, height: 0 },
    shadowOpacity: 0.45,
    shadowRadius: 14,
    elevation: 14,
  },
  floatingSearchInput: {
    flex: 1,
    fontSize: 14,
    color: colors.textStrong,
    paddingVertical: 0,
  },
  floatingCancelBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    marginLeft: 4,
  },
  floatingCancelText: {
    fontSize: 14,
    fontWeight: '600',
    color: colors.accent,
  },
  floatingSearchResultsArea: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 140,
  },
  searchEmptyCard: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 60,
    paddingHorizontal: 20,
  },
  searchEmptyTitle: {
    fontSize: 16,
    fontWeight: '600',
    color: colors.textStrong,
    marginBottom: 6,
  },
  searchEmptySub: {
    fontSize: 13,
    color: colors.sub,
    textAlign: 'center',
  },
  topNavActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  navBackBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    marginRight: 8,
  },
  topActionBtn: {
    width: 36,
    height: 36,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : 'rgba(0, 0, 0, 0.05)',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.1)' : 'rgba(0, 0, 0, 0.06)',
    position: 'relative',
  },
  searchCancelBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    justifyContent: 'center',
    alignItems: 'center',
  },
  searchCancelText: {
    fontSize: 14,
    color: colors.accent,
    fontWeight: '700',
  },
  navScreenTitle: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.textStrong,
    letterSpacing: -0.3,
  },
  navScreenSub: {
    fontSize: 12,
    color: colors.sub,
    marginTop: 2,
    fontWeight: '500',
  },
  stickyIslandWrapper: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 6,
    backgroundColor: 'transparent',
    zIndex: 20,
  },
  searchSection: {
    paddingTop: 2,
    paddingBottom: 2,
  },
  floatingIslandCard: {
    paddingHorizontal: 0,
    paddingTop: 2,
    paddingBottom: 2,
  },
  islandNavRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 8,
  },
  islandNavLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    flex: 1,
    marginRight: 10,
  },
  islandBackBtn: {
    padding: 4,
    marginRight: 4,
  },
  islandDirTitle: {
    fontSize: 14,
    fontWeight: '700',
    color: colors.textStrong,
    flex: 1,
  },
  islandNavRight: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  islandIconBtn: {
    width: 32,
    height: 32,
    borderRadius: 10,
    backgroundColor: colors.cardSecondary,
    borderWidth: 1,
    borderColor: colors.cardBorder,
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  transferBadge: {
    position: 'absolute',
    top: -4,
    right: -4,
    backgroundColor: colors.accent,
    borderRadius: 8,
    minWidth: 16,
    height: 16,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 3,
  },
  transferBadgeText: {
    color: '#ffffff',
    fontSize: 9,
    fontWeight: 'bold',
  },
  islandSearchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchBox: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.06)' : colors.card,
    borderRadius: 12,
    paddingHorizontal: 10,
    height: 38,
    borderWidth: 1,
    borderColor: colors.cardBorder,
  },
  searchDockPlaceholder: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 38,
    borderRadius: 12,
    backgroundColor: isDark ? 'rgba(56, 189, 248, 0.08)' : 'rgba(2, 132, 199, 0.06)',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(56, 189, 248, 0.3)' : 'rgba(2, 132, 199, 0.25)',
    borderStyle: 'dashed',
  },
  searchDockPlaceholderText: {
    fontSize: 12,
    fontWeight: '600',
    color: colors.accent,
  },
  searchInput: {
    flex: 1,
    color: colors.textStrong,
    fontSize: 13,
    padding: 0,
  },
  sortToggleBtn: {
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.05)' : 'rgba(0, 0, 0, 0.04)',
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.09)' : 'rgba(0, 0, 0, 0.06)',
  },
  sortToggleText: {
    color: colors.accent,
    fontSize: 11,
    fontWeight: 'bold',
  },
  cardsListSection: {
    paddingHorizontal: 16,
    paddingTop: 6,
    paddingBottom: 110,
  },

  listCenter: { flex: 1, justifyContent: 'center', alignItems: 'center', minHeight: 320 },
  emptyText: { color: colors.muted, fontSize: 15 },
  fileRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.card, padding: 12, borderRadius: 12, marginBottom: 8 },
  fileRowSelected: { borderWidth: 1.5, borderColor: colors.accent },
  checkbox: { marginLeft: 10, justifyContent: 'center', alignItems: 'center' },
  fileIconBox: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center', backgroundColor: colors.input, borderRadius: 8, marginRight: 12 },
  fileInfo: { flex: 1, justifyContent: 'center' },
  fileName: { color: colors.text, fontSize: 15, fontWeight: '500' },
  fileMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 12, marginTop: 4 },
  fileSize: { color: colors.sub, fontSize: 12 },
  fileDate: { color: colors.muted, fontSize: 11 },

  // Floating bottom action bar (positioned cleanly above CustomFloatingTabBar)
  bottomBarWrapper: {
    position: 'absolute',
    left: 14,
    right: 14,
    bottom: Platform.OS === 'ios' ? 96 : 86,
    zIndex: 95,
    alignItems: 'center',
  },
  bottomBarContainer: {
    width: '100%',
    borderRadius: 22,
    paddingTop: 8,
    paddingBottom: 8,
    paddingHorizontal: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: isDark ? 0.35 : 0.15,
    shadowRadius: 14,
    elevation: 8,
    overflow: 'hidden',
  },
  bottomBarTop: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  bottomBarCountBadge: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 8,
    backgroundColor: isDark ? 'rgba(56, 189, 248, 0.15)' : 'rgba(14, 165, 233, 0.12)',
  },
  bottomBarCount: {
    color: colors.accent,
    fontSize: 12,
    fontWeight: '700',
  },
  bottomBarTopActions: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  bottomBarSelectAll: {
    color: colors.accent,
    fontSize: 13,
    fontWeight: '700',
  },
  bottomBarExitBtn: {
    marginLeft: 14,
    paddingVertical: 2,
    paddingHorizontal: 6,
  },
  bottomBarExitText: {
    color: colors.muted,
    fontSize: 13,
    fontWeight: '600',
  },
  bottomBarDivider: {
    height: 1,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.06)',
    marginVertical: 4,
  },
  bottomBarBtns: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    alignItems: 'center',
    paddingTop: 2,
  },
  bottomBarBtn: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 4,
    paddingHorizontal: 8,
    minWidth: 44,
  },
  bottomBarBtnText: {
    color: colors.textStrong,
    fontSize: 11,
    marginTop: 3,
    fontWeight: '600',
  },

  // Overlays & Dialogs
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.65)', justifyContent: 'flex-end' },
  dialogOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.65)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  dialogCard: {
    width: '100%',
    maxWidth: 340,
    backgroundColor: colors.card,
    borderRadius: 24,
    paddingTop: 24,
    paddingBottom: 20,
    paddingHorizontal: 22,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    elevation: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.35,
    shadowRadius: 20,
  },
  dialogIconBadge: {
    width: 56,
    height: 56,
    borderRadius: 28,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 14,
  },
  dialogTitle: {
    color: colors.textStrong,
    fontSize: 18,
    fontWeight: '700',
    textAlign: 'center',
    marginBottom: 6,
  },
  dialogSub: {
    color: colors.sub,
    fontSize: 13,
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 18,
    paddingHorizontal: 8,
  },
  dialogInput: {
    width: '100%',
    backgroundColor: colors.input,
    borderRadius: 14,
    paddingHorizontal: 16,
    height: 50,
    color: colors.textStrong,
    fontSize: 15,
    borderWidth: 1,
    borderColor: colors.divider,
    marginBottom: 20,
  },
  dialogActions: {
    flexDirection: 'row',
    width: '100%',
    gap: 12,
  },
  dialogBtn: {
    flex: 1,
    height: 46,
    borderRadius: 14,
    justifyContent: 'center',
    alignItems: 'center',
  },
  dialogCancelBtn: {
    backgroundColor: colors.input,
  },
  dialogCancelText: {
    color: colors.text,
    fontSize: 15,
    fontWeight: '600',
  },
  dialogConfirmBtn: {
    backgroundColor: colors.accent,
  },
  dialogConfirmText: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '700',
  },

  // Dropdown Menu
  menuOverlayContainer: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 99999,
    elevation: 99999,
  },
  menuBackdrop: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'transparent',
  },
  dropdownMenu: {
    position: 'absolute',
    top: STATUS_BAR_HEIGHT + 45,
    right: 16,
    borderRadius: 16,
    padding: 6,
    width: 165,
    backgroundColor: isDark ? 'rgba(30, 41, 59, 0.94)' : 'rgba(255, 255, 255, 0.94)',
    borderWidth: 1,
    borderColor: isDark ? 'rgba(255, 255, 255, 0.12)' : 'rgba(0, 0, 0, 0.08)',
    elevation: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: isDark ? 0.35 : 0.12,
    shadowRadius: 14,
    zIndex: 100000,
    overflow: 'hidden',
  },
  menuItem: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 10,
    borderRadius: 14,
  },
  menuItemIconBox: {
    width: 32,
    height: 32,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  menuText: { color: colors.textStrong, fontSize: 14, fontWeight: '600' },
  menuDivider: {
    height: 1,
    backgroundColor: isDark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.05)',
    marginHorizontal: 8,
    marginVertical: 3,
  },
  divider: { height: 1, backgroundColor: colors.divider, marginVertical: 4 },
  stickyIslandFocused: {
    zIndex: 120,
  },
  floatingIslandCardFocused: {
    borderColor: isDark ? 'rgba(56, 189, 248, 0.4)' : 'rgba(14, 165, 233, 0.35)',
    shadowColor: colors.accent,
    shadowOpacity: 0.25,
    shadowRadius: 16,
    elevation: 12,
  },

  // Action sheet details
  actionSheet: {
    backgroundColor: colors.card,
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    padding: 22,
    paddingBottom: Platform.OS === 'ios' ? 36 : 24,
    borderTopWidth: 1,
    borderTopColor: 'rgba(255, 255, 255, 0.08)',
  },
  sheetGrabPill: {
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: colors.divider,
    alignSelf: 'center',
    marginBottom: 16,
  },
  detailHeader: { alignItems: 'center', marginBottom: 16 },
  detailIconBadge: {
    width: 58,
    height: 58,
    borderRadius: 29,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 10,
  },
  detailName: { color: colors.textStrong, fontSize: 16, fontWeight: '700', textAlign: 'center', paddingHorizontal: 12 },
  detailRows: { backgroundColor: colors.input, borderRadius: 18, padding: 14, marginBottom: 16 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 6 },
  detailLabel: { color: colors.sub, fontSize: 13, width: 68 },
  detailValue: { color: colors.text, fontSize: 13, flex: 1, textAlign: 'right', fontWeight: '500' },
  detailActionBtn: {
    flex: 1,
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.input,
    borderRadius: 14,
  },
  detailActionText: { color: colors.textStrong, fontSize: 14, fontWeight: '600' },
  actionSheetCancel: { alignItems: 'center', justifyContent: 'center', backgroundColor: colors.input, borderRadius: 14, height: 48 },
  actionSheetCancelText: { color: colors.textStrong, fontSize: 15, fontWeight: '700' },

  // Rename & Mkdir backward compatibility aliases
  renameBox: { backgroundColor: colors.card, borderRadius: 24, padding: 22, margin: 24 },
  renameTitle: { color: colors.textStrong, fontSize: 18, fontWeight: '700', textAlign: 'center', marginBottom: 16 },
  renameInput: { backgroundColor: colors.input, borderRadius: 14, paddingHorizontal: 14, height: 50, color: colors.textStrong, fontSize: 15, marginBottom: 16 },
  renameBtns: { flexDirection: 'row', justifyContent: 'space-between', gap: 10 },
  renameBtn: { flex: 1, borderRadius: 14, height: 46, justifyContent: 'center', alignItems: 'center' },
  renameBtnText: { color: colors.text, fontSize: 15, fontWeight: '600' },

  // Target Picker
  pickerContainer: { flex: 1, backgroundColor: colors.bg },
  pickerHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, paddingTop: Platform.OS === 'ios' ? 60 : 16, backgroundColor: colors.card, borderBottomWidth: 1, borderBottomColor: colors.divider },
  pickerUpBtn: { flexDirection: 'row', alignItems: 'center' },
  pickerUpText: { color: colors.textStrong, fontSize: 14, marginLeft: 4, fontWeight: '600' },
  pickerTitle: { color: colors.textStrong, fontSize: 17, fontWeight: 'bold' },
  pickerPath: { color: colors.accent, fontSize: 13, paddingHorizontal: 16, paddingVertical: 8, backgroundColor: 'rgba(59,130,246,0.08)' },
  pickerList: { padding: 12 },
  pickerRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: colors.card, borderRadius: 14, padding: 14, marginBottom: 8 },
  pickerFolderName: { color: colors.text, fontSize: 15, marginLeft: 10, flex: 1, fontWeight: '500' },
  pickerFooter: { padding: 16, backgroundColor: colors.card, borderTopWidth: 1, borderTopColor: colors.divider, paddingBottom: Platform.OS === 'ios' ? 28 : 16 },
  pickerConfirmBtn: { backgroundColor: colors.accent, borderRadius: 14, paddingVertical: 14, alignItems: 'center' },
  pickerConfirmText: { color: '#ffffff', fontSize: 16, fontWeight: 'bold' },

  // Transfer Modal
  transferModal: { flex: 1, backgroundColor: colors.bg },
  transferHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', padding: 20, paddingTop: Platform.OS === 'ios' ? 60 : 20, backgroundColor: colors.card, borderBottomWidth: 1, borderBottomColor: colors.divider },
  transferTitle: { color: colors.textStrong, fontSize: 18, fontWeight: 'bold' },
  closeText: { color: colors.accent, fontSize: 15, fontWeight: 'bold' },
  transferContent: { padding: 16 },
  transferRow: {
    backgroundColor: colors.card,
    padding: 14,
    borderRadius: 18,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.05)',
  },
  transferTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 10,
  },
  transferIconBox: {
    width: 38,
    height: 38,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
  },
  transferHeaderContent: {
    flex: 1,
    marginRight: 8,
  },
  transferName: {
    color: colors.textStrong,
    fontSize: 14,
    fontWeight: '600',
    marginBottom: 3,
  },
  transferTagRow: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  transferStatusTag: {
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 6,
  },
  transferStatusTagText: {
    fontSize: 11,
    fontWeight: 'bold',
  },
  transferActionGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  transferActionBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
  },
  transferProgressBar: {
    height: 6,
    backgroundColor: 'rgba(255, 255, 255, 0.08)',
    borderRadius: 3,
    overflow: 'hidden',
    marginBottom: 8,
  },
  transferProgressFill: {
    height: '100%',
    borderRadius: 3,
  },
  transferMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  transferMetaLeft: {
    flex: 1,
    alignItems: 'flex-start',
  },
  transferSizeText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    fontWeight: '500',
  },
  transferMetaCenter: {
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  transferPctText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    fontWeight: 'bold',
  },
  transferMetaRight: {
    flex: 1,
    alignItems: 'flex-end',
  },
  transferSpeedText: {
    fontSize: 12,
    fontVariant: ['tabular-nums'],
    fontWeight: '600',
    textAlign: 'right',
  },
});