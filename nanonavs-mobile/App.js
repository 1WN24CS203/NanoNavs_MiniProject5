import React, { useState, useEffect, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  ScrollView,
  TextInput,
  Modal,
  Alert,
  Dimensions,
  SafeAreaView,
  StatusBar,
  Platform,
  AppState
} from 'react-native';
import {
  subscribeTelemetryState,
  startBackgroundTrip,
  stopBackgroundTrip,
  restoreBackgroundTripIfActive,
  setConfiguredServerUrl,
  flushOfflineFrames,
  incrementManualHazard
} from './backgroundTelemetry';

const { width } = Dimensions.get('window');

// Default Backend URL (Vercel Production or Local LAN Server)
const DEFAULT_SERVER_URL = 'https://nanonavs.vercel.app';

const AUTH_TOKEN_KEY = '@nanonavs_auth_token';
const AUTH_USER_KEY = '@nanonavs_auth_user';

export default function App() {
  // Navigation
  const [currentTab, setCurrentTab] = useState('cockpit'); // 'cockpit' | 'rewards' | 'profile'
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);

  // Authentication State
  const [user, setUser] = useState({
    user_id: 'guest_driver',
    username: 'guest',
    full_name: 'Guest Driver',
    role: 'driver',
    points_balance: 5,
    km_driven: 0.0,
    anomalies_reported: 0
  });
  const [token, setToken] = useState('guest_token');
  const [authModalVisible, setAuthModalVisible] = useState(false);
  const [isSignup, setIsSignup] = useState(false);
  const [authUsername, setAuthUsername] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [authFullName, setAuthFullName] = useState('');
  const [showPassword, setShowPassword] = useState(false);

  // Trip & Cockpit Telemetry (Synced with headless backgroundTelemetry engine)
  const [tripActive, setTripActive] = useState(false);
  const [backgroundMode, setBackgroundMode] = useState('standby');
  const [permissionLabel, setPermissionLabel] = useState('Standby');
  const [speed, setSpeed] = useState(0);
  const [verticalG, setVerticalG] = useState(1.0);
  const [gyroVal, setGyroVal] = useState(0.0);
  const [acousticDb, setAcousticDb] = useState(68);
  const [roadScore, setRoadScore] = useState(100);
  const [handlingAlert, setHandlingAlert] = useState(false);
  const [packetsStreamed, setPacketsStreamed] = useState(0);
  const [queuedPackets, setQueuedPackets] = useState(0);
  const [tripDistanceKm, setTripDistanceKm] = useState(0.0);
  const [hazardsCount, setHazardsCount] = useState(0);
  const [lastGps, setLastGps] = useState(null);

  // Rewards & Coupons
  const [activeRewardsTab, setActiveRewardsTab] = useState('store'); // 'store' | 'vouchers'
  const [coupons, setCoupons] = useState([
    { coupon_id: 'CUP-TYRE-FREE', title: 'Free Tyre Alignment Check', brand: 'Apollo Tyres', points_cost: 200, discount_val: 'FREE SERVICE', description: '4-wheel laser alignment and nitrogen inflation.' },
    { coupon_id: 'CUP-COFFEE-50', title: '50% Off Highway Brew', brand: 'Third Wave Coffee', points_cost: 240, discount_val: '50% OFF', description: 'Valid on any cold brew or espresso beverage.' },
    { coupon_id: 'CUP-FASTAG-50', title: '₹50 FASTag Toll Credit', brand: 'NHAI FASTag', points_cost: 300, discount_val: '₹50 FREE', description: 'Instant RFID toll credit for highway corridors.' },
    { coupon_id: 'CUP-FUEL-100', title: '₹100 Fuel Cashback Voucher', brand: 'HPCL / Indian Oil', points_cost: 500, discount_val: '₹100 OFF', description: 'Valid on petrol or diesel refills of ₹500+.' },
    { coupon_id: 'CUP-WASH-200', title: '₹200 Off Express Vehicle Spa', brand: 'SpeedWash Hub', points_cost: 800, discount_val: '₹200 OFF', description: 'High-pressure foam wash and underbody rinse.' }
  ]);
  const [myVouchers, setMyVouchers] = useState([]);

  // Trip Conclusion Modal
  const [tripReportModal, setTripReportModal] = useState(false);
  const [lastEarnedPoints, setLastEarnedPoints] = useState(2);

  const appStateRef = useRef(AppState.currentState);

  // ── 1. Lifecycle, Background Restore & AppState Sync ───────────────────────

  useEffect(() => {
    const unsubscribe = subscribeTelemetryState((snap) => {
      setTripActive(!!snap.tripActive);
      setBackgroundMode(snap.backgroundMode || 'standby');
      setPermissionLabel(snap.permissionLabel || 'Standby');
      setSpeed(snap.speed || 0);
      setVerticalG(snap.verticalG ?? 1.0);
      setGyroVal(snap.gyroVal ?? 0.0);
      setAcousticDb(snap.acousticDb ?? 68);
      setRoadScore(snap.roadScore ?? 100);
      setHandlingAlert(!!snap.handlingAlert);
      setPacketsStreamed(snap.packetsStreamed || 0);
      setQueuedPackets(snap.queuedPackets || 0);
      setTripDistanceKm(snap.tripDistanceKm || 0.0);
      setHazardsCount(snap.hazardsCount || 0);
      if (snap.lastGps) setLastGps(snap.lastGps);
      if (snap.serverUrl) setServerUrl(snap.serverUrl);
    });

    restoreBackgroundTripIfActive();
    restoreAuthSession();

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (appStateRef.current.match(/inactive|background/) && nextState === 'active') {
        restoreBackgroundTripIfActive();
        flushOfflineFrames();
      }
      appStateRef.current = nextState;
    });

    return () => {
      unsubscribe();
      appStateSub.remove();
    };
  }, []);

  const restoreAuthSession = async () => {
    try {
      const [savedToken, savedUserRaw] = await Promise.all([
        AsyncStorage.getItem(AUTH_TOKEN_KEY),
        AsyncStorage.getItem(AUTH_USER_KEY),
      ]);
      if (savedUserRaw) {
        const parsedUser = JSON.parse(savedUserRaw);
        if (parsedUser && parsedUser.user_id) setUser(parsedUser);
      }
      if (savedToken && savedToken !== 'guest_token') {
        setToken(savedToken);
        try {
          const res = await fetch(`${serverUrl}/api/auth/me`, {
            headers: { Authorization: `Bearer ${savedToken}` },
          });
          if (res.ok) {
            const data = await res.json();
            if (data.user) {
              setUser(data.user);
              await AsyncStorage.setItem(AUTH_USER_KEY, JSON.stringify(data.user));
            }
          } else if (res.status === 401 || res.status === 403) {
            await AsyncStorage.multiRemove([AUTH_TOKEN_KEY, AUTH_USER_KEY]);
            setToken('guest_token');
          }
        } catch (netErr) {
          // Keep cached user offline until network returns
        }
      }
    } catch (e) {}
  };

  useEffect(() => {
    fetchCouponsCatalog();
  }, [serverUrl]);

  const fetchCouponsCatalog = async () => {
    try {
      const res = await fetch(`${serverUrl}/api/rewards/coupons?_t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (res.ok) {
        const data = await res.json();
        if (data.coupons && data.coupons.length > 0) {
          setCoupons(data.coupons);
        }
      }
    } catch (e) {
      console.log('Using cached coupon catalog:', e.message);
    }
  };

  // ── 2. Trip Lifecycle & Background Service Controls ────────────────────────

  const toggleTrip = () => {
    if (!tripActive) {
      startTrip();
    } else {
      stopTrip();
    }
  };

  const startTrip = async () => {
    const snap = await startBackgroundTrip({
      userId: user.user_id,
      token,
      serverUrl,
    });
    if (snap.backgroundMode === 'foreground_fallback' && Platform.OS !== 'web') {
      Alert.alert(
        'Background Permission Recommended',
        'Location permission is set to "While Using App". To keep collecting data when your screen is locked or while using other apps, allow location "All the time" in Settings.'
      );
    }
  };

  const stopTrip = async () => {
    const { snapshot, serverResponse } = await stopBackgroundTrip();

    const dist = snapshot.tripDistanceKm || 0;
    const hazards = snapshot.hazardsCount || 0;
    const durationSec = snapshot.startTime ? (Date.now() - snapshot.startTime) / 1000 : 0;
    const qualifiedOffline = dist >= 0.25 && durationSec >= 20;
    const fallbackEarned = qualifiedOffline ? Math.min(9, Math.max(1, Math.round(dist * 1.0)) + hazards * 2) : 0;
    const earned = serverResponse?.points_earned !== undefined ? serverResponse.points_earned : fallbackEarned;
    setLastEarnedPoints(earned);

    const newBal =
      serverResponse?.new_points_balance !== undefined && serverResponse?.new_points_balance !== null
        ? serverResponse.new_points_balance
        : (user.points_balance || 0) + earned;

    if (serverResponse?.calibrated_user) {
      setUser(serverResponse.calibrated_user);
    } else if (earned > 0) {
      setUser((prev) => ({
        ...prev,
        points_balance: newBal,
        km_driven: parseFloat(((prev.km_driven || 0) + dist).toFixed(1)),
        anomalies_reported: (prev.anomalies_reported || 0) + hazards,
      }));
    }

    setTripReportModal(true);
  };

  const handleFlagHazard = async () => {
    incrementManualHazard();

    const coords = lastGps || { latitude: 12.9716, longitude: 77.5946 };
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (token && token !== 'guest_token') headers['Authorization'] = `Bearer ${token}`;
      await fetch(`${serverUrl}/api/anomalies/report`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          anomaly_type: 'pothole',
          severity: 'high',
          latitude: coords.latitude,
          longitude: coords.longitude,
          user_id: user?.user_id || 'guest_driver',
          description: 'Driver flagged road hazard from mobile rig',
        }),
      });
    } catch (e) {}

    Alert.alert('Hazard Flagged', 'Submitted for Server Employee verification (civic report • 0 pts).');
  };

  // ── 3. Rewards & Coupon Redemption (Single-Digit) ──────────────────────────

  const handleRedeemCoupon = async (coupon) => {
    if (user.points_balance < coupon.points_cost) {
      Alert.alert(
        'Insufficient Points',
        `This voucher costs ${coupon.points_cost} pts. Your balance is ${user.points_balance} pts. Earn more points by taking a drive!`
      );
      return;
    }

    try {
      const res = await fetch(`${serverUrl}/api/rewards/redeem`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ coupon_id: coupon.coupon_id })
      });

      const data = await res.json();
      const code = data?.redemption?.promo_code || `NANO-${coupon.coupon_id.split('-')[1]}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

      // Deduct single-digit points
      const updatedBalance = user.points_balance - coupon.points_cost;
      setUser(prev => ({ ...prev, points_balance: updatedBalance }));

      const newVoucher = {
        id: `VCH-${Date.now()}`,
        title: coupon.title,
        brand: coupon.brand,
        discount: coupon.discount_val,
        promoCode: code,
        redeemedAt: new Date().toLocaleDateString()
      };
      setMyVouchers(prev => [newVoucher, ...prev]);

      Alert.alert(
        'Voucher Claimed! 🎉',
        `Successfully redeemed for ${coupon.points_cost} pts!\n\nPromo Code: ${code}\nPresent at ${coupon.brand} to claim.`
      );
      setActiveRewardsTab('vouchers');
    } catch (err) {
      // Fallback direct redemption
      const updatedBalance = user.points_balance - coupon.points_cost;
      setUser(prev => ({ ...prev, points_balance: updatedBalance }));
      const fallbackCode = `NANO-${coupon.coupon_id.split('-')[1]}-89X2`;
      setMyVouchers(prev => [
        {
          id: `VCH-${Date.now()}`,
          title: coupon.title,
          brand: coupon.brand,
          discount: coupon.discount_val,
          promoCode: fallbackCode,
          redeemedAt: 'Just now'
        },
        ...prev
      ]);
      Alert.alert('Voucher Claimed! 🎉', `Promo Code: ${fallbackCode}`);
      setActiveRewardsTab('vouchers');
    }
  };

  // ── 4. UI Layout & Screens ──────────────────────────────────────────────────

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#09090b" />

      {/* Top Precision Header */}
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <View style={styles.brandBadge}>
            <Text style={styles.brandIconText}>⚡</Text>
          </View>
          <View>
            <Text style={styles.brandTitle}>NanoNavs</Text>
            <Text style={styles.brandSub}>EXPO DRIVER RIG v3.0</Text>
          </View>
        </View>

        <View style={styles.headerRight}>
          <TouchableOpacity
            style={styles.pointsPill}
            onPress={() => setCurrentTab('rewards')}
          >
            <Text style={styles.pointsPillText}>🪙 {user.points_balance} pts</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.profileBtn}
            onPress={() => setAuthModalVisible(true)}
          >
            <Text style={styles.profileBtnText}>👤</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Body Stage */}
      <View style={styles.bodyStage}>

        {/* ── TAB 1: COCKPIT HUD ────────────────────────────────────────────── */}
        {currentTab === 'cockpit' && (
          <ScrollView contentContainerStyle={styles.scrollContent}>
            
            {/* Status Strip */}
            <View style={styles.statusStrip}>
              <View style={styles.statusDotRow}>
                <View style={[styles.statusDot, tripActive ? styles.dotGreen : styles.dotAmber]} />
                <Text style={styles.statusText}>
                  {tripActive
                    ? backgroundMode === 'background_service'
                      ? 'Background Telemetry Active'
                      : 'Active 10Hz Telemetry Stream'
                    : 'Sensors Standby'}
                </Text>
              </View>
              <Text style={styles.packetsBadge}>
                {packetsStreamed} pkts{queuedPackets > 0 ? ` (${queuedPackets} queued)` : ''}
              </Text>
            </View>

            {/* Background Service Status Card */}
            {tripActive && (
              <View
                style={[
                  styles.bgBanner,
                  backgroundMode === 'background_service' ? styles.bgBannerActive : styles.bgBannerWarn,
                ]}
              >
                <Text
                  style={[
                    styles.bgBannerTitle,
                    backgroundMode === 'background_service' ? styles.bgTitleActive : styles.bgTitleWarn,
                  ]}
                >
                  {backgroundMode === 'background_service'
                    ? '🟢 BACKGROUND COLLECTION ENABLED'
                    : '🟡 FOREGROUND-ONLY MODE'}
                </Text>
                <Text style={styles.bgBannerDesc}>
                  {backgroundMode === 'background_service'
                    ? 'You can minimize NanoNavs, open navigation/other apps, or lock your screen — GPS & IMU road data continues streaming uninterrupted.'
                    : `Permission: ${permissionLabel}. Enable "Allow all the time" location access to keep collecting while using other apps.`}
                </Text>
              </View>
            )}

            {/* Speedometer Ring */}
            <View style={styles.speedometerCard}>
              <View style={styles.speedRing}>
                <Text style={styles.speedNum}>{speed}</Text>
                <Text style={styles.speedUnit}>KM / H</Text>
              </View>

              <View style={styles.telemetryGrid}>
                <View style={styles.telemetryCell}>
                  <Text style={styles.telemetryLabel}>Vertical G</Text>
                  <Text style={styles.telemetryVal}>{verticalG.toFixed(2)}g</Text>
                </View>
                <View style={styles.telemetryCell}>
                  <Text style={styles.telemetryLabel}>Gyro Rad/s</Text>
                  <Text style={styles.telemetryVal}>{gyroVal.toFixed(2)}</Text>
                </View>
                <View style={styles.telemetryCell}>
                  <Text style={styles.telemetryLabel}>Acoustic dB</Text>
                  <Text style={styles.telemetryVal}>{acousticDb} dB</Text>
                </View>
                <View style={styles.telemetryCell}>
                  <Text style={styles.telemetryLabel}>Road Quality</Text>
                  <Text style={[styles.telemetryVal, { color: '#34d399' }]}>{roadScore}</Text>
                </View>
              </View>
            </View>

            {/* Slide 11 Phone-Handling Guard Alert */}
            {handlingAlert && (
              <View style={styles.guardBanner}>
                <Text style={styles.guardBannerText}>
                  ⚠️ Phone handling motion detected — anomaly trigger suppressed
                </Text>
              </View>
            )}

            {/* Cockpit Actions */}
            <View style={styles.cockpitActions}>
              <TouchableOpacity
                style={[styles.btnFlag, !tripActive && styles.btnDisabled]}
                disabled={!tripActive}
                onPress={handleFlagHazard}
              >
                <Text style={styles.btnFlagText}>⚠️ Flag Hazard (0 pts)</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={[styles.btnTrip, tripActive ? styles.btnTripActive : styles.btnTripStart]}
                onPress={toggleTrip}
              >
                <Text style={styles.btnTripText}>
                  {tripActive ? '■  END TRIP' : '▶  START TRIP'}
                </Text>
              </TouchableOpacity>
            </View>

            {/* Architecture Info Notice */}
            <View style={styles.architectureCard}>
              <Text style={styles.archTitle}>CENTRAL BRAIN vs. MOBILE SENSOR RIG</Text>
              <Text style={styles.archDesc}>
                This phone app strictly acts as an edge telemetry collector. All universal map defect promotions and centroid clustering decisions are computed on the Central Brain.
              </Text>
            </View>
          </ScrollView>
        )}

        {/* ── TAB 2: REWARDS WALLET (SINGLE-DIGIT) ─────────────────────────── */}
        {currentTab === 'rewards' && (
          <ScrollView contentContainerStyle={styles.scrollContent}>
            {/* Rewards Balance Banner */}
            <View style={styles.rewardsHero}>
              <Text style={styles.rewardsHeroCaption}>ACCUMULATED DRIVER BALANCE</Text>
              <Text style={styles.rewardsBigNumber}>🪙 {user.points_balance} pts</Text>
              <View style={styles.rulesRow}>
                <Text style={styles.ruleChip}>📍 +1 pt / km</Text>
                <Text style={styles.ruleChip}>🛡️ Moving Trips (≥250m)</Text>
                <Text style={styles.ruleChip}>✨ +5 pts welcome</Text>
              </View>
            </View>

            {/* Segmented Store vs My Vouchers */}
            <View style={styles.segmentedRow}>
              <TouchableOpacity
                style={[styles.segBtn, activeRewardsTab === 'store' && styles.segBtnActive]}
                onPress={() => setActiveRewardsTab('store')}
              >
                <Text style={styles.segBtnText}>Voucher Store</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.segBtn, activeRewardsTab === 'vouchers' && styles.segBtnActive]}
                onPress={() => setActiveRewardsTab('vouchers')}
              >
                <Text style={styles.segBtnText}>My Vouchers ({myVouchers.length})</Text>
              </TouchableOpacity>
            </View>

            {/* Store View */}
            {activeRewardsTab === 'store' ? (
              <View style={styles.couponsList}>
                {coupons.map((c) => {
                  const canAfford = user.points_balance >= c.points_cost;
                  return (
                    <View key={c.coupon_id} style={styles.couponCard}>
                      <View style={styles.couponHeader}>
                        <Text style={styles.couponBrand}>{c.brand}</Text>
                        <View style={styles.costBadge}>
                          <Text style={styles.costBadgeText}>{c.points_cost} PTS</Text>
                        </View>
                      </View>
                      <Text style={styles.couponTitle}>{c.title}</Text>
                      <Text style={styles.couponDesc}>{c.description}</Text>
                      <TouchableOpacity
                        style={[styles.btnRedeem, !canAfford && styles.btnDisabled]}
                        disabled={!canAfford}
                        onPress={() => handleRedeemCoupon(c)}
                      >
                        <Text style={styles.btnRedeemText}>
                          {canAfford ? `Claim for ${c.points_cost} pts` : `Need ${c.points_cost} pts`}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  );
                })}
              </View>
            ) : (
              /* My Vouchers View */
              <View style={styles.couponsList}>
                {myVouchers.length === 0 ? (
                  <View style={styles.emptyCard}>
                    <Text style={styles.emptyText}>No active vouchers yet.</Text>
                    <Text style={styles.emptySub}>Earn points by driving to claim discounted vouchers!</Text>
                  </View>
                ) : (
                  myVouchers.map((v) => (
                    <View key={v.id} style={styles.voucherCard}>
                      <View style={styles.couponHeader}>
                        <Text style={styles.couponBrand}>{v.brand}</Text>
                        <Text style={styles.statusBadgeActive}>ACTIVE</Text>
                      </View>
                      <Text style={styles.couponTitle}>{v.title}</Text>
                      <View style={styles.codeBox}>
                        <Text style={styles.codeText}>{v.promoCode}</Text>
                        <TouchableOpacity
                          style={styles.btnCopy}
                          onPress={() => Alert.alert('Promo Code', `Code: ${v.promoCode} copied!`)}
                        >
                          <Text style={styles.btnCopyText}>Copy</Text>
                        </TouchableOpacity>
                      </View>
                      <Text style={styles.voucherMeta}>Redeemed {v.redeemedAt} • Valid for 30 days</Text>
                    </View>
                  ))
                )}
              </View>
            )}
          </ScrollView>
        )}

        {/* ── TAB 3: PROFILE & SETTINGS ────────────────────────────────────── */}
        {currentTab === 'profile' && (
          <ScrollView contentContainerStyle={styles.scrollContent}>
            <View style={styles.profileCard}>
              <View style={styles.profileAvatar}>
                <Text style={{ fontSize: 32 }}>👤</Text>
              </View>
              <Text style={styles.profileName}>{user.full_name}</Text>
              <Text style={styles.profileEmail}>{user.email || 'guest@nanonavs.com'}</Text>
              <View style={styles.roleTag}>
                <Text style={styles.roleTagText}>{(user.role === 'admin' || user.role === 'staff') ? 'Platform Team' : 'Verified Driver'}</Text>
              </View>
            </View>

            {/* Telemetry Sync Status */}
            <View style={styles.settingsSection}>
              <Text style={styles.sectionHeader}>TELEMETRY & BACKGROUND SYNC</Text>
              <Text style={styles.serverHint}>
                Encrypted real-time road telemetry and offline hazard queue are automatically synchronized while driving.
              </Text>
            </View>

            <TouchableOpacity
              style={styles.btnLogout}
              onPress={async () => {
                const tok = token;
                if (tok && tok !== 'guest_token') {
                  try {
                    await fetch(`${serverUrl}/api/auth/logout`, {
                      method: 'POST',
                      headers: { Authorization: `Bearer ${tok}` },
                    });
                  } catch (e) {}
                }
                await AsyncStorage.multiRemove([AUTH_TOKEN_KEY, AUTH_USER_KEY]).catch(() => {});
                setToken('guest_token');
                setUser({
                  user_id: 'guest_driver',
                  username: 'guest',
                  full_name: 'Guest Driver',
                  role: 'driver',
                  points_balance: 5,
                  km_driven: 0.0,
                  anomalies_reported: 0
                });
                Alert.alert('Signed Out', 'Reverted to Guest Driver session with 5 pts.');
              }}
            >
              <Text style={styles.btnLogoutText}>Sign Out</Text>
            </TouchableOpacity>
          </ScrollView>
        )}

      </View>

      {/* Bottom Precision Tab Bar */}
      <View style={styles.tabBar}>
        <TouchableOpacity
          style={[styles.tabItem, currentTab === 'cockpit' && styles.tabItemActive]}
          onPress={() => setCurrentTab('cockpit')}
        >
          <Text style={[styles.tabIcon, currentTab === 'cockpit' && styles.tabIconActive]}>🧭</Text>
          <Text style={[styles.tabText, currentTab === 'cockpit' && styles.tabTextActive]}>Cockpit</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.tabItem, currentTab === 'rewards' && styles.tabItemActive]}
          onPress={() => setCurrentTab('rewards')}
        >
          <Text style={[styles.tabIcon, currentTab === 'rewards' && styles.tabIconActive]}>🎁</Text>
          <Text style={[styles.tabText, currentTab === 'rewards' && styles.tabTextActive]}>Rewards</Text>
        </TouchableOpacity>

        <TouchableOpacity
          style={[styles.tabItem, currentTab === 'profile' && styles.tabItemActive]}
          onPress={() => setCurrentTab('profile')}
        >
          <Text style={[styles.tabIcon, currentTab === 'profile' && styles.tabIconActive]}>⚙️</Text>
          <Text style={[styles.tabText, currentTab === 'profile' && styles.tabTextActive]}>Settings</Text>
        </TouchableOpacity>
      </View>

      {/* Trip Conclusion Modal */}
      <Modal visible={tripReportModal} transparent animationType="slide">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>Mission Concluded</Text>
            <Text style={styles.modalSub}>Telemetry processed by Central Server</Text>

            <View style={styles.modalPointsCard}>
              <Text style={styles.modalPointsCaption}>Rewards Earned This Trip</Text>
              <Text style={styles.modalPointsVal}>+{lastEarnedPoints} pts</Text>
              <Text style={styles.modalPointsTotal}>New Balance: {user.points_balance} pts</Text>
            </View>

            <View style={styles.modalStatsGrid}>
              <View style={styles.modalStatCell}>
                <Text style={styles.modalStatLabel}>Distance</Text>
                <Text style={styles.modalStatVal}>{tripDistanceKm.toFixed(1)} km</Text>
              </View>
              <View style={styles.modalStatCell}>
                <Text style={styles.modalStatLabel}>Hazards</Text>
                <Text style={styles.modalStatVal}>{hazardsCount}</Text>
              </View>
              <View style={styles.modalStatCell}>
                <Text style={styles.modalStatLabel}>Road Score</Text>
                <Text style={[styles.modalStatVal, { color: '#34d399' }]}>{roadScore}</Text>
              </View>
            </View>

            <TouchableOpacity
              style={styles.modalCloseBtn}
              onPress={() => setTripReportModal(false)}
            >
              <Text style={styles.modalCloseBtnText}>Done & Collect Points</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Auth Modal */}
      <Modal visible={authModalVisible} transparent animationType="fade">
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{isSignup ? 'Driver Sign Up' : 'Driver Sign In'}</Text>
            <Text style={styles.modalSub}>Secure your driver rig and redeem single-digit rewards</Text>

            {isSignup && (
              <>
                <TextInput
                  style={styles.authInput}
                  placeholder="Full Name (e.g. Rahul Sharma)"
                  placeholderTextColor="#71717a"
                  value={authFullName}
                  onChangeText={setAuthFullName}
                />
                <TextInput
                  style={styles.authInput}
                  placeholder="Email (e.g. driver@nanonavs.com)"
                  placeholderTextColor="#71717a"
                  value={authEmail}
                  onChangeText={setAuthEmail}
                  autoCapitalize="none"
                  keyboardType="email-address"
                />
              </>
            )}

            <TextInput
              style={styles.authInput}
              placeholder="Username or Email"
              placeholderTextColor="#71717a"
              value={authUsername}
              onChangeText={setAuthUsername}
              autoCapitalize="none"
            />

            <View style={styles.passwordRow}>
              <TextInput
                style={styles.passwordInput}
                placeholder="Password"
                placeholderTextColor="#71717a"
                secureTextEntry={!showPassword}
                value={authPassword}
                onChangeText={setAuthPassword}
              />
              <TouchableOpacity
                style={styles.passwordEyeBtn}
                onPress={() => setShowPassword((prev) => !prev)}
                accessibilityLabel={showPassword ? 'Hide password' : 'Show password'}
              >
                <Text style={styles.passwordEyeText}>{showPassword ? '🙈 Hide' : '👁️ View'}</Text>
              </TouchableOpacity>
            </View>

            {isSignup && (
              <Text style={styles.passwordRulesText}>
                Password rules: min 8 chars, 1 uppercase, 1 lowercase, 1 number, 1 special char (!@#$%), no spaces.
              </Text>
            )}

            <TouchableOpacity
              style={styles.authSubmitBtn}
              onPress={async () => {
                const cleanId = authUsername.trim();
                if (!cleanId || !authPassword) {
                  Alert.alert('Missing Credentials', 'Please enter your username/email and password.');
                  return;
                }
                if (isSignup) {
                  if (authPassword.length < 8) {
                    Alert.alert('Weak Password', 'Password must be at least 8 characters long.');
                    return;
                  }
                  if (/\s/.test(authPassword)) {
                    Alert.alert('Invalid Password', 'Password must not contain spaces.');
                    return;
                  }
                  if (!/[A-Z]/.test(authPassword) || !/[a-z]/.test(authPassword) || !/[0-9]/.test(authPassword) || !/[^A-Za-z0-9\s]/.test(authPassword)) {
                    Alert.alert(
                      'Weak Password',
                      'Include at least 1 uppercase letter, 1 lowercase letter, 1 number, and 1 special character.'
                    );
                    return;
                  }
                }
                try {
                  const endpoint = isSignup ? '/api/auth/signup' : '/api/auth/login';
                  const cleanEmail = authEmail.trim() || (cleanId.includes('@') ? cleanId : `${cleanId}@nanonavs.com`);
                  const body = isSignup
                    ? {
                        username: cleanId,
                        email: cleanEmail,
                        password: authPassword,
                        full_name: authFullName.trim() || cleanId,
                        role: 'driver',
                      }
                    : {
                        username_or_email: cleanId,
                        password: authPassword,
                        portal: 'driver',
                      };
                  const res = await fetch(`${serverUrl}${endpoint}`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                  });
                  const data = await res.json();
                  if (res.ok && data.user) {
                    setUser(data.user);
                    const newTok = data.token || 'guest_token';
                    setToken(newTok);
                    await AsyncStorage.setItem(AUTH_TOKEN_KEY, newTok);
                    await AsyncStorage.setItem(AUTH_USER_KEY, JSON.stringify(data.user));
                    setAuthModalVisible(false);
                    Alert.alert('Welcome!', `Signed in as ${data.user.full_name || data.user.username}. Session saved.`);
                    return;
                  }
                  Alert.alert('Authentication Failed', data.detail || 'Check your credentials and try again.');
                } catch (e) {
                  Alert.alert('Server Unreachable', 'Could not reach the NanoNavs server to verify your account. Check your Server URL in Settings.');
                }
              }}
            >
              <Text style={styles.authSubmitBtnText}>{isSignup ? 'Create Account (+5 pts)' : 'Sign In'}</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.authToggleBtn}
              onPress={() => setIsSignup(!isSignup)}
            >
              <Text style={styles.authToggleBtnText}>
                {isSignup ? 'Already have an account? Sign In' : 'New driver? Register (+5 pts)'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={styles.authGuestBtn}
              onPress={() => setAuthModalVisible(false)}
            >
              <Text style={styles.authGuestBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

    </SafeAreaView>
  );
}

// ── Styles (Shadcn Dark Zinc / Tesla HUD) ───────────────────────────────────

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#09090b',
  },
  header: {
    height: 56,
    borderBottomWidth: 1,
    borderBottomColor: '#27272a',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    backgroundColor: '#0e0e11',
  },
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  brandBadge: {
    width: 30,
    height: 30,
    borderRadius: 8,
    backgroundColor: '#18181b',
    borderWidth: 1,
    borderColor: '#3f3f46',
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandIconText: {
    fontSize: 14,
  },
  brandTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#fafafa',
    letterSpacing: -0.3,
  },
  brandSub: {
    fontSize: 9,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    color: '#06b6d4',
    letterSpacing: 0.8,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pointsPill: {
    backgroundColor: '#18181b',
    borderWidth: 1,
    borderColor: '#3f3f46',
    borderRadius: 20,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  pointsPillText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#fbbf24',
  },
  profileBtn: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#18181b',
    borderWidth: 1,
    borderColor: '#27272a',
    alignItems: 'center',
    justifyContent: 'center',
  },
  profileBtnText: {
    fontSize: 14,
  },
  bodyStage: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    paddingBottom: 24,
  },
  statusStrip: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  statusDotRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  dotGreen: {
    backgroundColor: '#10b981',
  },
  dotAmber: {
    backgroundColor: '#f59e0b',
  },
  statusText: {
    fontSize: 12,
    color: '#a1a1aa',
  },
  packetsBadge: {
    fontSize: 11,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    color: '#71717a',
  },
  speedometerCard: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 16,
    padding: 20,
    alignItems: 'center',
    marginBottom: 14,
  },
  speedRing: {
    width: 140,
    height: 140,
    borderRadius: 70,
    borderWidth: 3,
    borderColor: '#06b6d4',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#09090b',
    marginVertical: 10,
  },
  speedNum: {
    fontSize: 48,
    fontWeight: '800',
    color: '#ffffff',
    letterSpacing: -1,
  },
  speedUnit: {
    fontSize: 11,
    fontWeight: '700',
    color: '#71717a',
    letterSpacing: 1,
  },
  telemetryGrid: {
    flexDirection: 'row',
    width: '100%',
    marginTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#1f1f23',
    paddingTop: 12,
  },
  telemetryCell: {
    flex: 1,
    alignItems: 'center',
  },
  telemetryLabel: {
    fontSize: 10,
    color: '#71717a',
    marginBottom: 2,
  },
  telemetryVal: {
    fontSize: 14,
    fontWeight: '700',
    color: '#fafafa',
  },
  guardBanner: {
    backgroundColor: 'rgba(245, 158, 11, 0.15)',
    borderWidth: 1,
    borderColor: 'rgba(245, 158, 11, 0.35)',
    borderRadius: 8,
    padding: 10,
    marginBottom: 14,
  },
  guardBannerText: {
    fontSize: 11,
    color: '#fbbf24',
    lineHeight: 16,
  },
  bgBanner: {
    borderWidth: 1,
    borderRadius: 10,
    padding: 12,
    marginBottom: 14,
  },
  bgBannerActive: {
    backgroundColor: 'rgba(16, 185, 129, 0.1)',
    borderColor: 'rgba(16, 185, 129, 0.35)',
  },
  bgBannerWarn: {
    backgroundColor: 'rgba(245, 158, 11, 0.1)',
    borderColor: 'rgba(245, 158, 11, 0.35)',
  },
  bgBannerTitle: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.6,
    marginBottom: 4,
  },
  bgTitleActive: {
    color: '#34d399',
  },
  bgTitleWarn: {
    color: '#fbbf24',
  },
  bgBannerDesc: {
    fontSize: 11,
    color: '#a1a1aa',
    lineHeight: 16,
  },
  cockpitActions: {
    gap: 10,
    marginBottom: 16,
  },
  btnFlag: {
    backgroundColor: '#18181b',
    borderWidth: 1,
    borderColor: '#3f3f46',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  btnFlagText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#fbbf24',
  },
  btnTrip: {
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: 'center',
  },
  btnTripStart: {
    backgroundColor: '#06b6d4',
  },
  btnTripActive: {
    backgroundColor: '#f43f5e',
  },
  btnTripText: {
    fontSize: 15,
    fontWeight: '800',
    color: '#ffffff',
    letterSpacing: 0.5,
  },
  btnDisabled: {
    opacity: 0.4,
  },
  architectureCard: {
    backgroundColor: '#0e0e11',
    borderWidth: 1,
    borderColor: '#1f1f23',
    borderRadius: 12,
    padding: 14,
  },
  archTitle: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: '#06b6d4',
    marginBottom: 4,
  },
  archDesc: {
    fontSize: 11,
    color: '#71717a',
    lineHeight: 16,
  },
  rewardsHero: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 16,
    padding: 20,
    alignItems: 'center',
    marginBottom: 14,
  },
  rewardsHeroCaption: {
    fontSize: 11,
    fontWeight: '700',
    color: '#71717a',
    letterSpacing: 0.8,
  },
  rewardsBigNumber: {
    fontSize: 36,
    fontWeight: '800',
    color: '#ffffff',
    marginVertical: 6,
  },
  rulesRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 6,
  },
  ruleChip: {
    fontSize: 11,
    color: '#a1a1aa',
    backgroundColor: '#18181b',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: '#27272a',
  },
  segmentedRow: {
    flexDirection: 'row',
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 10,
    padding: 4,
    marginBottom: 14,
  },
  segBtn: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderRadius: 6,
  },
  segBtnActive: {
    backgroundColor: '#18181b',
  },
  segBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: '#fafafa',
  },
  couponsList: {
    gap: 12,
  },
  couponCard: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 12,
    padding: 14,
  },
  couponHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  couponBrand: {
    fontSize: 12,
    fontWeight: '600',
    color: '#06b6d4',
  },
  costBadge: {
    backgroundColor: 'rgba(251, 191, 36, 0.15)',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  costBadgeText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#fbbf24',
  },
  couponTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: '#ffffff',
    marginBottom: 4,
  },
  couponDesc: {
    fontSize: 12,
    color: '#a1a1aa',
    lineHeight: 16,
    marginBottom: 12,
  },
  btnRedeem: {
    backgroundColor: '#18181b',
    borderWidth: 1,
    borderColor: '#3f3f46',
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: 'center',
  },
  btnRedeemText: {
    fontSize: 13,
    fontWeight: '700',
    color: '#fafafa',
  },
  voucherCard: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 12,
    padding: 14,
  },
  statusBadgeActive: {
    fontSize: 10,
    fontWeight: '700',
    color: '#34d399',
    backgroundColor: 'rgba(52, 211, 153, 0.15)',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  codeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#09090b',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginVertical: 8,
  },
  codeText: {
    fontSize: 14,
    fontFamily: Platform.OS === 'ios' ? 'Courier' : 'monospace',
    fontWeight: '700',
    color: '#06b6d4',
  },
  btnCopy: {
    backgroundColor: '#18181b',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6,
  },
  btnCopyText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#fafafa',
  },
  voucherMeta: {
    fontSize: 11,
    color: '#71717a',
  },
  emptyCard: {
    padding: 24,
    alignItems: 'center',
  },
  emptyText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#fafafa',
  },
  emptySub: {
    fontSize: 12,
    color: '#71717a',
    marginTop: 4,
  },
  profileCard: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 16,
    padding: 20,
    alignItems: 'center',
    marginBottom: 16,
  },
  profileAvatar: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: '#18181b',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 10,
  },
  profileName: {
    fontSize: 18,
    fontWeight: '700',
    color: '#ffffff',
  },
  profileEmail: {
    fontSize: 13,
    color: '#71717a',
    marginTop: 2,
  },
  roleTag: {
    backgroundColor: 'rgba(6, 182, 212, 0.15)',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 12,
    marginTop: 8,
  },
  roleTagText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#06b6d4',
  },
  settingsSection: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 16,
    padding: 16,
    marginBottom: 16,
  },
  sectionHeader: {
    fontSize: 10,
    fontWeight: '700',
    letterSpacing: 0.8,
    color: '#71717a',
    marginBottom: 8,
  },
  serverInput: {
    backgroundColor: '#09090b',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: '#fafafa',
    fontSize: 13,
  },
  serverHint: {
    fontSize: 11,
    color: '#71717a',
    marginTop: 6,
    lineHeight: 15,
  },
  btnLogout: {
    backgroundColor: 'rgba(244, 63, 94, 0.1)',
    borderWidth: 1,
    borderColor: 'rgba(244, 63, 94, 0.3)',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  btnLogoutText: {
    fontSize: 14,
    fontWeight: '600',
    color: '#fb7185',
  },
  tabBar: {
    height: 58,
    borderTopWidth: 1,
    borderTopColor: '#27272a',
    flexDirection: 'row',
    backgroundColor: '#0e0e11',
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tabItemActive: {},
  tabIcon: {
    fontSize: 18,
    opacity: 0.5,
  },
  tabIconActive: {
    opacity: 1,
  },
  tabText: {
    fontSize: 10,
    color: '#71717a',
    marginTop: 2,
  },
  tabTextActive: {
    color: '#06b6d4',
    fontWeight: '700',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.85)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  modalCard: {
    backgroundColor: '#121215',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 18,
    padding: 22,
    width: '100%',
    maxWidth: 360,
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#ffffff',
    textAlign: 'center',
  },
  modalSub: {
    fontSize: 12,
    color: '#71717a',
    textAlign: 'center',
    marginTop: 4,
    marginBottom: 16,
  },
  modalPointsCard: {
    backgroundColor: '#09090b',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    marginBottom: 14,
  },
  modalPointsCaption: {
    fontSize: 11,
    color: '#71717a',
  },
  modalPointsVal: {
    fontSize: 32,
    fontWeight: '800',
    color: '#fbbf24',
    marginVertical: 4,
  },
  modalPointsTotal: {
    fontSize: 12,
    color: '#a1a1aa',
  },
  modalStatsGrid: {
    flexDirection: 'row',
    borderTopWidth: 1,
    borderTopColor: '#1f1f23',
    paddingTop: 10,
    marginBottom: 16,
  },
  modalStatCell: {
    flex: 1,
    alignItems: 'center',
  },
  modalStatLabel: {
    fontSize: 10,
    color: '#71717a',
  },
  modalStatVal: {
    fontSize: 13,
    fontWeight: '700',
    color: '#fafafa',
    marginTop: 2,
  },
  modalCloseBtn: {
    backgroundColor: '#06b6d4',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
  },
  modalCloseBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#ffffff',
  },
  authInput: {
    backgroundColor: '#09090b',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: '#fafafa',
    fontSize: 13,
    marginBottom: 10,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#09090b',
    borderWidth: 1,
    borderColor: '#27272a',
    borderRadius: 8,
    marginBottom: 10,
    paddingRight: 8,
  },
  passwordInput: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    color: '#fafafa',
    fontSize: 13,
  },
  passwordEyeBtn: {
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: '#18181b',
  },
  passwordEyeText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#06b6d4',
  },
  passwordRulesText: {
    fontSize: 11,
    color: '#a1a1aa',
    lineHeight: 16,
    marginBottom: 10,
  },
  authSubmitBtn: {
    backgroundColor: '#06b6d4',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 4,
  },
  authSubmitBtnText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#ffffff',
  },
  authToggleBtn: {
    paddingVertical: 8,
    alignItems: 'center',
    marginTop: 6,
  },
  authToggleBtnText: {
    fontSize: 12,
    color: '#a1a1aa',
  },
  authGuestBtn: {
    paddingVertical: 6,
    alignItems: 'center',
  },
  authGuestBtnText: {
    fontSize: 12,
    color: '#71717a',
  },
});
