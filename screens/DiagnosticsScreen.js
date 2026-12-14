import React, { useState, useCallback, useEffect } from 'react';
import {
  StyleSheet, Text, View, ScrollView, TouchableOpacity, ActivityIndicator,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  Activity, Wifi, Trash2, RefreshCw, CheckCircle2, XCircle,
  AlertTriangle, Server, Gauge, Wrench,
} from 'lucide-react-native';
import { useTheme } from '../ThemeContext';
import { apiFetchJson, getRequestLog, clearRequestLog, resetNetworkPool } from '../utils/apiClient';
import { BUNDLED_API_VERSION } from '../utils/bundledApi';
import appConfig from '../app.json';

const APP_VERSION = appConfig.expo.version;

function actionOf(url) {
  const m = String(url || '').match(/[?&]action=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : '其他';
}

function timeOf(ts) {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

function maskUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

export default function DiagnosticsScreen({ navigation }) {
  const { colors } = useTheme();
  const [checking, setChecking] = useState(false);
  const [serverUrl, setServerUrl] = useState('');
  const [serverApiVersion, setServerApiVersion] = useState('—');
  const [statusMs, setStatusMs] = useState(null);
  const [lastError, setLastError] = useState('');
  const [logs, setLogs] = useState([]);

  const refreshLogs = useCallback(() => setLogs(getRequestLog()), []);

  useEffect(() => {
    let alive = true;
    (async () => {
      const url = await AsyncStorage.getItem('@server_url');
      if (alive) setServerUrl(maskUrl(url));
    })();
    refreshLogs();
    return () => { alive = false; };
  }, [refreshLogs]);

  const runCheck = useCallback(async () => {
    setChecking(true);
    setLastError('');
    try {
      const url = await AsyncStorage.getItem('@server_url');
      const token = await AsyncStorage.getItem('@api_token');
      if (!url || !token) throw new Error('尚未配置服务器地址或 API Token');

      const started = Date.now();
      const data = await apiFetchJson(
        `${maskUrl(url)}/api.php?token=${encodeURIComponent(token)}&action=status`,
        {}, 10000, 0,
      );
      setStatusMs(Date.now() - started);
      setServerApiVersion(data?.api_version || data?.version || '未知');
    } catch (e) {
      setLastError(e?.message || String(e));
      setStatusMs(null);
    } finally {
      setChecking(false);
      refreshLogs();
    }
  }, [refreshLogs]);

  const versionMatch = serverApiVersion === BUNDLED_API_VERSION;

  return (
    <View style={[styles.root, { backgroundColor: colors.bg }]}>
      <View style={[styles.header, { backgroundColor: colors.bar }]}>
        <TouchableOpacity style={styles.backBtn} onPress={() => navigation.goBack()}>
          <Text style={[styles.backText, { color: colors.accent }]}>‹ 返回</Text>
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.textStrong }]}>连接诊断</Text>
        <TouchableOpacity style={styles.backBtn} onPress={runCheck} disabled={checking}>
          {checking
            ? <ActivityIndicator size="small" color={colors.accent} />
            : <RefreshCw size={18} color={colors.accent} />}
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <Text style={[styles.sectionTitle, { color: colors.sub }]}>服务端状态</Text>
        <View style={[styles.card, { backgroundColor: colors.card }]}>
          <View style={styles.row}>
            <Server size={17} color={colors.accent} />
            <Text style={[styles.rowLabel, { color: colors.sub }]}>服务器</Text>
            <Text style={[styles.rowValue, { color: colors.textStrong }]} numberOfLines={1}>{serverUrl || '未配置'}</Text>
          </View>
          <View style={styles.row}>
            <Wrench size={17} color={colors.purple} />
            <Text style={[styles.rowLabel, { color: colors.sub }]}>App 版本</Text>
            <Text style={[styles.rowValue, { color: colors.textStrong }]}>v{APP_VERSION}</Text>
          </View>
          <View style={styles.row}>
            <Activity size={17} color={colors.accent} />
            <Text style={[styles.rowLabel, { color: colors.sub }]}>内置 API</Text>
            <Text style={[styles.rowValue, { color: colors.textStrong }]}>{BUNDLED_API_VERSION}</Text>
          </View>
          <View style={styles.row}>
            {versionMatch
              ? <CheckCircle2 size={17} color={colors.green} />
              : <AlertTriangle size={17} color="#f59e0b" />}
            <Text style={[styles.rowLabel, { color: colors.sub }]}>服务端 API</Text>
            <Text style={[styles.rowValue, { color: versionMatch ? colors.green : '#f59e0b' }]}>{serverApiVersion}</Text>
          </View>
          <View style={styles.row}>
            <Gauge size={17} color={colors.accent} />
            <Text style={[styles.rowLabel, { color: colors.sub }]}>status 耗时</Text>
            <Text style={[styles.rowValue, { color: statusMs == null ? colors.sub : (statusMs > 6000 ? '#f59e0b' : colors.green) }]}>
              {statusMs == null ? '未检测' : `${statusMs} ms`}
            </Text>
          </View>
          {lastError ? (
            <View style={styles.errorBox}>
              <XCircle size={15} color={colors.red} />
              <Text style={[styles.errorText, { color: colors.red }]}>{lastError}</Text>
            </View>
          ) : null}
          <TouchableOpacity style={[styles.primaryBtn, { backgroundColor: colors.accent }]} onPress={runCheck} disabled={checking}>
            {checking
              ? <ActivityIndicator size="small" color="#ffffff" />
              : <Text style={styles.primaryBtnText}>重新检测连接</Text>}
          </TouchableOpacity>
        </View>

        <View style={styles.sectionHeader}>
          <Text style={[styles.sectionTitle, { color: colors.sub }]}>最近请求（Token 已隐藏）</Text>
          <View style={styles.sectionActions}>
            <TouchableOpacity onPress={() => { resetNetworkPool(); }} style={styles.miniBtn}>
              <Wifi size={14} color={colors.accent} />
              <Text style={[styles.miniBtnText, { color: colors.accent }]}>重置连接池</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { clearRequestLog(); refreshLogs(); }} style={styles.miniBtn}>
              <Trash2 size={14} color={colors.sub} />
              <Text style={[styles.miniBtnText, { color: colors.sub }]}>清空</Text>
            </TouchableOpacity>
          </View>
        </View>

        {logs.length === 0 ? (
          <Text style={[styles.empty, { color: colors.sub }]}>暂无请求记录。进入任意页面或点「重新检测」后即会记录。</Text>
        ) : logs.slice(0, 25).map((item, idx) => {
          const good = item.ok && (!item.status || item.status < 400);
          const color = good ? colors.green : (item.error === 'timeout' ? '#f59e0b' : colors.red);
          return (
            <View key={`${item.at}-${idx}`} style={[styles.logRow, { backgroundColor: colors.card }]}>
              <Text style={[styles.logTime, { color: colors.sub }]}>{timeOf(item.at)}</Text>
              <Text style={[styles.logAction, { color: colors.textStrong }]} numberOfLines={1}>{actionOf(item.url)}</Text>
              <Text style={[styles.logMs, { color: item.ms > 6000 ? '#f59e0b' : colors.sub }]}>{item.ms}ms</Text>
              <Text style={[styles.logStatus, { color }]}>
                {good ? (item.status || 'OK') : (item.error === 'timeout' ? '超时' : (item.status || item.error || '失败'))}
              </Text>
            </View>
          );
        })}
        <View style={{ height: 32 }} />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 16, paddingTop: 48, paddingBottom: 12,
  },
  headerTitle: { fontSize: 17, fontWeight: '700' },
  backBtn: { minWidth: 62, alignItems: 'center' },
  backText: { fontSize: 14 },
  content: { padding: 16 },
  sectionTitle: { fontSize: 12, fontWeight: '700', marginBottom: 10, marginTop: 4 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 18 },
  sectionActions: { flexDirection: 'row', gap: 12, marginBottom: 10 },
  miniBtn: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  miniBtnText: { fontSize: 11 },
  card: { borderRadius: 16, padding: 14 },
  row: { flexDirection: 'row', alignItems: 'center', minHeight: 34, gap: 10 },
  rowLabel: { fontSize: 13, width: 84 },
  rowValue: { fontSize: 13, flex: 1, textAlign: 'right', fontWeight: '600' },
  errorBox: { flexDirection: 'row', alignItems: 'flex-start', gap: 6, marginTop: 10 },
  errorText: { fontSize: 12, flex: 1 },
  primaryBtn: { marginTop: 14, height: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  primaryBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },
  empty: { fontSize: 12, lineHeight: 18, padding: 10 },
  logRow: { flexDirection: 'row', alignItems: 'center', borderRadius: 10, paddingHorizontal: 10, paddingVertical: 9, marginBottom: 6, gap: 8 },
  logTime: { fontSize: 11, width: 58 },
  logAction: { fontSize: 12, flex: 1 },
  logMs: { fontSize: 11, width: 58, textAlign: 'right' },
  logStatus: { fontSize: 11, width: 62, textAlign: 'right', fontWeight: '700' },
});
