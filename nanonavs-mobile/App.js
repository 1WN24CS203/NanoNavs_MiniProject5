import React, { useState, useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { WebView } from 'react-native-webview';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  Modal,
  TextInput,
  Alert,
  SafeAreaView,
  StatusBar,
  Platform,
  AppState,
  BackHandler,
  ActivityIndicator,
} from 'react-native';
import {
  subscribeTelemetryState,
  startBackgroundTrip,
  stopBackgroundTrip,
  restoreBackgroundTripIfActive,
  setConfiguredServerUrl,
  setTelemetryAuth,
  flushOfflineFrames,
  incrementManualHazard,
  getTelemetrySnapshot,
} from './backgroundTelemetry';

const DEFAULT_SERVER_URL = 'https://nanonavs.vercel.app';
const AUTH_TOKEN_KEY = '@nanonavs_auth_token';
const AUTH_USER_KEY = '@nanonavs_auth_user';
const WEBVIEW_PUSH_INTERVAL_MS = 400;

export default function App() {
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [urlInput, setUrlInput] = useState(DEFAULT_SERVER_URL);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [webError, setWebError] = useState(false);
  const [webLoading, setWebLoading] = useState(true);

  const [tripActive, setTripActive] = useState(false);
  const [backgroundMode, setBackgroundMode] = useState('standby');
  const [permissionLabel, setPermissionLabel] = useState('Standby');
  const [queuedPackets, setQueuedPackets] = useState(0);

  const webViewRef = useRef(null);
  const lastInjectedTsRef = useRef(0);
  const appStateRef = useRef(AppState.currentState);
  const canGoBackRef = useRef(false);

  const injectSnapshotIntoWebView = (snap) => {
    if (!webViewRef.current || !snap || appStateRef.current !== 'active') return;
    const payloadJson = JSON.stringify(snap);
    webViewRef.current.injectJavaScript(
      `if (typeof window.onNativeTelemetryTick === 'function') { window.onNativeTelemetryTick(${payloadJson}); } true;`
    );
  };

  useEffect(() => {
    const unsubscribe = subscribeTelemetryState((snap) => {
      setTripActive(!!snap.tripActive);
      setBackgroundMode(snap.backgroundMode || 'standby');
      setPermissionLabel(snap.permissionLabel || 'Standby');
      setQueuedPackets(snap.queuedPackets || 0);
      if (snap.serverUrl) {
        setServerUrl(snap.serverUrl);
        setUrlInput(snap.serverUrl);
      }

      const now = Date.now();
      if (now - lastInjectedTsRef.current >= WEBVIEW_PUSH_INTERVAL_MS) {
        lastInjectedTsRef.current = now;
        injectSnapshotIntoWebView(snap);
      }
    });

    (async () => {
      try {
        const [savedToken, savedUserRaw] = await Promise.all([
          AsyncStorage.getItem(AUTH_TOKEN_KEY),
          AsyncStorage.getItem(AUTH_USER_KEY),
        ]);
        const parsedUser = savedUserRaw ? JSON.parse(savedUserRaw) : null;
        if (savedToken || parsedUser?.user_id) {
          setTelemetryAuth({
            userId: parsedUser?.user_id || 'guest_driver',
            token: savedToken,
          });
        }
      } catch (e) {}
      await restoreBackgroundTripIfActive();
    })();

    const appSub = AppState.addEventListener('change', (nextState) => {
      if (appStateRef.current.match(/inactive|background/) && nextState === 'active') {
        restoreBackgroundTripIfActive().then((snap) => {
          flushOfflineFrames();
          injectSnapshotIntoWebView(snap);
        });
      }
      appStateRef.current = nextState;
    });

    const backSub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (canGoBackRef.current && webViewRef.current) {
        webViewRef.current.goBack();
        return true;
      }
      return false;
    });

    return () => {
      unsubscribe();
      appSub.remove();
      backSub.remove();
    };
  }, []);

  const handleWebViewMessage = async (event) => {
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (!msg || !msg.type) return;

      if (msg.type === 'NATIVE_AUTH_SYNC') {
        const uid = msg.userId || 'guest_driver';
        const tok = msg.token || 'guest_token';
        setTelemetryAuth({ userId: uid, token: tok });
        await AsyncStorage.setItem(AUTH_TOKEN_KEY, tok).catch(() => {});
        await AsyncStorage.setItem(AUTH_USER_KEY, JSON.stringify({ user_id: uid })).catch(() => {});
      } else if (msg.type === 'NATIVE_START_TRIP') {
        const snap = await startBackgroundTrip({
          tripId: msg.tripId,
          userId: msg.userId || 'guest_driver',
          token: msg.token || null,
          serverUrl: msg.serverUrl || serverUrl,
        });
        injectSnapshotIntoWebView(snap);
        if (snap.backgroundMode === 'foreground_fallback' && Platform.OS !== 'web') {
          Alert.alert(
            'Allow Background Location',
            'Permission is currently "While Using App". Set Location permission to "Allow all the time" in Android Settings so telemetry continues when locked.'
          );
        }
      } else if (msg.type === 'NATIVE_STOP_TRIP') {
        const result = await stopBackgroundTrip();
        if (webViewRef.current) {
          const jsonRes = JSON.stringify(result);
          webViewRef.current.injectJavaScript(
            `if (typeof window.onNativeTripEnded === 'function') { window.onNativeTripEnded(${jsonRes}); } true;`
          );
        }
      } else if (msg.type === 'NATIVE_FLAG_HAZARD') {
        incrementManualHazard();
      } else if (msg.type === 'NATIVE_GET_STATUS') {
        injectSnapshotIntoWebView(getTelemetrySnapshot());
      }
    } catch (e) {}
  };

  const handleSaveServerUrl = async () => {
    const clean = (urlInput || DEFAULT_SERVER_URL).trim().replace(/\/+$/, '');
    await setConfiguredServerUrl(clean);
    setServerUrl(clean);
    setWebError(false);
    setWebLoading(true);
    setSettingsVisible(false);
    if (webViewRef.current) {
      webViewRef.current.reload();
    }
  };

  const targetWebUrl = `${serverUrl}/mobile?native=1`;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#09090b" />

      {/* Ultra-compact native status strip for lock-screen service state + server switcher */}
      <View style={styles.nativeBar}>
        <View style={styles.nativeStatusLeft}>
          <View
            style={[
              styles.dot,
              tripActive
                ? backgroundMode === 'background_service'
                  ? styles.dotGreen
                  : styles.dotAmber
                : styles.dotIdle,
            ]}
          />
          <Text style={styles.nativeBarText} numberOfLines={1}>
            {tripActive
              ? backgroundMode === 'background_service'
                ? 'Lock-Screen Background Active (Battery Saver)'
                : `Foreground Mode • ${permissionLabel}`
              : 'NanoNavs Native App • Google Maps Ready'}
            {queuedPackets > 0 ? ` • ${queuedPackets} queued` : ''}
          </Text>
        </View>
        <TouchableOpacity
          style={styles.gearBtn}
          onPress={() => setSettingsVisible(true)}
          accessibilityLabel="Server settings"
        >
          <Text style={styles.gearText}>⚙️</Text>
        </TouchableOpacity>
      </View>

      {/* Main Identical Web Mobile UI + Google Maps View */}
      <View style={styles.webWrap}>
        {webError ? (
          <View style={styles.errorCard}>
            <Text style={styles.errorTitle}>Cannot Reach NanoNavs Server</Text>
            <Text style={styles.errorSub}>
              Check your mobile internet connection or configure a local PC LAN URL ({serverUrl}).
              {tripActive ? '\n\nActive trip telemetry is safely buffering offline.' : ''}
            </Text>
            <TouchableOpacity
              style={styles.retryBtn}
              onPress={() => {
                setWebError(false);
                setWebLoading(true);
                webViewRef.current?.reload();
              }}
            >
              <Text style={styles.retryBtnText}>Retry Connection</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.secondaryBtn}
              onPress={() => setSettingsVisible(true)}
            >
              <Text style={styles.secondaryBtnText}>Change Server URL</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <WebView
            ref={webViewRef}
            source={{ uri: targetWebUrl }}
            style={styles.webview}
            javaScriptEnabled={true}
            domStorageEnabled={true}
            geolocationEnabled={true}
            mixedContentMode="always"
            originWhitelist={['*']}
            allowsBackForwardNavigationGestures={true}
            injectedJavaScriptBeforeContentLoaded={`window.__NANONAVS_NATIVE_APP__ = true; true;`}
            onMessage={handleWebViewMessage}
            onNavigationStateChange={(navState) => {
              canGoBackRef.current = !!navState.canGoBack;
            }}
            onLoadStart={() => setWebLoading(true)}
            onLoadEnd={() => {
              setWebLoading(false);
              injectSnapshotIntoWebView(getTelemetrySnapshot());
            }}
            onError={() => {
              setWebLoading(false);
              setWebError(true);
            }}
          />
        )}

        {webLoading && !webError && (
          <View style={styles.loadingOverlay} pointerEvents="none">
            <ActivityIndicator size="large" color="#06b6d4" />
            <Text style={styles.loadingText}>Loading Google Maps &amp; Driver Cockpit...</Text>
          </View>
        )}
      </View>

      {/* Server URL Configuration Modal */}
      <Modal visible={settingsVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Server Connection URL</Text>
            <Text style={styles.modalSub}>
              Default uses cloud backend ({DEFAULT_SERVER_URL}). Use your PC LAN IP only for local testing.
            </Text>
            <TextInput
              style={styles.input}
              value={urlInput}
              onChangeText={setUrlInput}
              placeholder="https://nanonavs.vercel.app"
              placeholderTextColor="#71717a"
              autoCapitalize="none"
              autoCorrect={false}
            />
            <View style={styles.modalActions}>
              <TouchableOpacity
                style={styles.modalBtnSec}
                onPress={() => setSettingsVisible(false)}
              >
                <Text style={styles.modalBtnSecText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.modalBtnPri}
                onPress={handleSaveServerUrl}
              >
                <Text style={styles.modalBtnPriText}>Save &amp; Reload</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#09090b' },
  nativeBar: {
    height: 32,
    backgroundColor: '#0c0f16',
    borderBottomWidth: 1,
    borderBottomColor: '#1e293b',
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  nativeStatusLeft: { flexDirection: 'row', alignItems: 'center', flex: 1, gap: 7 },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotGreen: { backgroundColor: '#10b981' },
  dotAmber: { backgroundColor: '#f59e0b' },
  dotIdle: { backgroundColor: '#06b6d4' },
  nativeBarText: { color: '#cbd5e1', fontSize: 11, fontWeight: '600', flex: 1 },
  gearBtn: { paddingHorizontal: 6, paddingVertical: 2 },
  gearText: { fontSize: 13 },
  webWrap: { flex: 1, position: 'relative', backgroundColor: '#09090b' },
  webview: { flex: 1, backgroundColor: '#09090b' },
  loadingOverlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(9, 9, 11, 0.88)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  loadingText: { color: '#e2e8f0', fontSize: 13, fontWeight: '600' },
  errorCard: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 28,
  },
  errorTitle: { color: '#fff', fontSize: 18, fontWeight: '700', marginBottom: 8 },
  errorSub: { color: '#94a3b8', fontSize: 13, textAlign: 'center', marginBottom: 20, lineHeight: 19 },
  retryBtn: {
    backgroundColor: '#06b6d4',
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 10,
    marginBottom: 10,
  },
  retryBtnText: { color: '#09090b', fontWeight: '700', fontSize: 14 },
  secondaryBtn: {
    borderWidth: 1,
    borderColor: '#334155',
    paddingHorizontal: 20,
    paddingVertical: 10,
    borderRadius: 10,
  },
  secondaryBtnText: { color: '#cbd5e1', fontWeight: '600', fontSize: 13 },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.72)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    backgroundColor: '#111827',
    borderRadius: 14,
    padding: 20,
    borderWidth: 1,
    borderColor: '#1f2937',
  },
  modalTitle: { color: '#fff', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  modalSub: { color: '#94a3b8', fontSize: 12, marginBottom: 12, lineHeight: 17 },
  input: {
    backgroundColor: '#09090b',
    color: '#fff',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 13,
    marginBottom: 16,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  modalBtnSec: { paddingHorizontal: 14, paddingVertical: 10, borderRadius: 8, backgroundColor: '#1e293b' },
  modalBtnSecText: { color: '#cbd5e1', fontWeight: '600', fontSize: 13 },
  modalBtnPri: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8, backgroundColor: '#06b6d4' },
  modalBtnPriText: { color: '#09090b', fontWeight: '700', fontSize: 13 },
});
