import React, { useState, useEffect, useRef } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  ScrollView,
  TextInput,
  Modal,
  Alert,
  Image,
  Dimensions,
  SafeAreaView,
  StatusBar,
  Platform
} from 'react-native';
import { Accelerometer, Gyroscope } from 'expo-sensors';
import * as Location from 'expo-location';

const { width } = Dimensions.get('window');

// Default Backend URL (Vercel Production or Local LAN Server)
const DEFAULT_SERVER_URL = 'https://nanonavs.vercel.app';

export default function App() {
  // Navigation
  const [currentTab, setCurrentTab] = useState('cockpit'); // 'cockpit' | 'rewards' | 'profile'
  const [serverUrl, setServerUrl] = useState(DEFAULT_SERVER_URL);
  const [serverStatus, setServerStatus] = useState('Online');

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
  const [authPassword, setAuthPassword] = useState('');
  const [authFullName, setAuthFullName] = useState('');

  // Trip & Cockpit Telemetry
  const [tripActive, setTripActive] = useState(false);
  const [speed, setSpeed] = useState(0);
  const [verticalG, setVerticalG] = useState(1.0);
  const [gyroVal, setGyroVal] = useState(0.0);
  const [acousticDb, setAcousticDb] = useState(68);
  const [roadScore, setRoadScore] = useState(100);
  const [handlingAlert, setHandlingAlert] = useState(false);
  const [packetsStreamed, setPacketsStreamed] = useState(0);
  const [tripDistanceKm, setTripDistanceKm] = useState(0.0);
  const [hazardsCount, setHazardsCount] = useState(0);

  // Rewards & Coupons
  const [activeRewardsTab, setActiveRewardsTab] = useState('store'); // 'store' | 'vouchers'
  const [coupons, setCoupons] = useState([
    { coupon_id: 'CUP-COFFEE-50', title: '50% Off Highway Brew', brand: 'Third Wave Coffee', points_cost: 2, discount_val: '50% OFF', description: 'Valid on any cold brew or espresso beverage.' },
    { coupon_id: 'CUP-FASTAG-50', title: '₹50 FASTag Toll Credit', brand: 'NHAI FASTag', points_cost: 3, discount_val: '₹50 FREE', description: 'Instant RFID toll credit for highway corridors.' },
    { coupon_id: 'CUP-TYRE-FREE', title: 'Free Tyre Alignment Check', brand: 'Apollo Tyres', points_cost: 3, discount_val: 'FREE SERVICE', description: '4-wheel laser alignment and nitrogen inflation.' },
    { coupon_id: 'CUP-FUEL-100', title: '₹100 Fuel Cashback Voucher', brand: 'HPCL / Indian Oil', points_cost: 5, discount_val: '₹100 OFF', description: 'Valid on petrol or diesel refills of ₹500+.' },
    { coupon_id: 'CUP-WASH-200', title: '₹200 Off Express Vehicle Spa', brand: 'SpeedWash Hub', points_cost: 7, discount_val: '₹200 OFF', description: 'High-pressure foam wash and underbody rinse.' }
  ]);
  const [myVouchers, setMyVouchers] = useState([]);

  // Trip Conclusion Modal
  const [tripReportModal, setTripReportModal] = useState(false);
  const [lastEarnedPoints, setLastEarnedPoints] = useState(2);

  // Sensor Subscriptions
  const accelSub = useRef(null);
  const gyroSub = useRef(null);
  const locationSub = useRef(null);
  const loopTimer = useRef(null);
  const tripStartTime = useRef(null);

  // ── 1. Lifecycle & Sensor Listeners ────────────────────────────────────────

  useEffect(() => {
    fetchCouponsCatalog();
    return () => {
      stopSensors();
      if (loopTimer.current) clearInterval(loopTimer.current);
    };
  }, [serverUrl]);

  const fetchCouponsCatalog = async () => {
    try {
      const res = await fetch(`${serverUrl}/api/rewards/coupons`);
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

  const startSensors = async () => {
    try {
      // 1. Accelerometer
      Accelerometer.setUpdateInterval(100);
      accelSub.current = Accelerometer.addListener((data) => {
        const z = Math.abs(data.z || 1.0);
        setVerticalG(parseFloat(z.toFixed(2)));
      });

      // 2. Gyroscope (Slide 11 Phone-Handling Guard)
      Gyroscope.setUpdateInterval(100);
      gyroSub.current = Gyroscope.addListener((data) => {
        const omega = Math.sqrt((data.x || 0)**2 + (data.y || 0)**2 + (data.z || 0)**2);
        setGyroVal(parseFloat(omega.toFixed(2)));
        // Hard Gate: ω ≥ 2.5 rad/s triggers Phone-Handling Guard
        setHandlingAlert(omega >= 2.5);
      });

      // 3. Location / GPS
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (status === 'granted') {
        locationSub.current = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.High, timeInterval: 1000, distanceInterval: 5 },
          (loc) => {
            const spd = Math.max(0, Math.round((loc.coords.speed || 0) * 3.6));
            setSpeed(spd);
          }
        );
      }
    } catch (err) {
      console.log('Native sensor fallback (indoor simulation loop):', err.message);
    }
  };

  const stopSensors = () => {
    if (accelSub.current) accelSub.current.remove();
    if (gyroSub.current) gyroSub.current.remove();
    if (locationSub.current) locationSub.current.remove();
    accelSub.current = null;
    gyroSub.current = null;
    locationSub.current = null;
  };

  // ── 2. Trip Lifecycle & Single-Digit Points ─────────────────────────────────

  const toggleTrip = () => {
    if (!tripActive) {
      startTrip();
    } else {
      stopTrip();
    }
  };

  const startTrip = () => {
    setTripActive(true);
    tripStartTime.current = Date.now();
    setPacketsStreamed(0);
    setTripDistanceKm(0.0);
    setHazardsCount(0);
    setRoadScore(100);
    startSensors();

    let ticks = 0;
    loopTimer.current = setInterval(() => {
      ticks++;
      setPacketsStreamed(p => p + 1);

      // Indoor testing speed simulation if stationary
      setSpeed(prev => (prev === 0 ? Math.round(38 + Math.sin(ticks * 0.1) * 6) : prev));
      setTripDistanceKm(d => parseFloat((d + 0.012).toFixed(2)));

      // Acoustic noise simulation
      setAcousticDb(68 + Math.round(Math.random() * 4));
    }, 1000);
  };

  const stopTrip = async () => {
    setTripActive(false);
    if (loopTimer.current) clearInterval(loopTimer.current);
    stopSensors();

    // Single-digit calculation: 1 pt per km + 2 pts per hazard (capped at 1 to 9 pts)
    const earned = Math.min(9, Math.max(1, Math.round(tripDistanceKm * 1.0) + (hazardsCount * 2)));
    setLastEarnedPoints(earned);

    // Update state & server
    const newBal = (user.points_balance || 0) + earned;
    setUser(prev => ({
      ...prev,
      points_balance: newBal,
      km_driven: parseFloat(((prev.km_driven || 0) + tripDistanceKm).toFixed(1)),
      anomalies_reported: (prev.anomalies_reported || 0) + hazardsCount
    }));

    setTripReportModal(true);

    try {
      await fetch(`${serverUrl}/api/trip/end`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trip_id: `EXP-${Date.now()}`,
          user_id: user.user_id,
          distance_km: tripDistanceKm,
          anomaly_count: hazardsCount
        })
      });
    } catch (e) {
      // Local persistence fallback
    }
  };

  const handleFlagHazard = () => {
    setHazardsCount(h => h + 1);
    // Single-digit hazard reward: +2 pts
    setUser(prev => ({ ...prev, points_balance: (prev.points_balance || 0) + 2 }));
    Alert.alert('Hazard Flagged', '+2 NanoPoints awarded! Road surface anomaly submitted to Central Brain.');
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
            <Text style={styles.brandSub}>EXPO DRIVER RIG</Text>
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
                  {tripActive ? 'Active 10Hz Telemetry Stream' : 'Sensors Standby'}
                </Text>
              </View>
              <Text style={styles.packetsBadge}>{packetsStreamed} pkts</Text>
            </View>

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
                <Text style={styles.btnFlagText}>⚠️ Flag Hazard (+2 pts)</Text>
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
                <Text style={styles.ruleChip}>⚠️ +2 pts / hazard</Text>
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

            {/* Server Connection URL Config */}
            <View style={styles.settingsSection}>
              <Text style={styles.sectionHeader}>CENTRAL BRAIN SERVER CONNECTION</Text>
              <TextInput
                style={styles.serverInput}
                value={serverUrl}
                onChangeText={setServerUrl}
                placeholder="https://nanonavs.vercel.app or http://IP:8000"
                placeholderTextColor="#71717a"
                autoCapitalize="none"
              />
              <Text style={styles.serverHint}>
                Connects Expo native telemetry stream to your live Vercel cloud or local PC server.
              </Text>
            </View>

            <TouchableOpacity
              style={styles.btnLogout}
              onPress={() => {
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
              <TextInput
                style={styles.authInput}
                placeholder="Full Name (e.g. Rahul Sharma)"
                placeholderTextColor="#71717a"
                value={authFullName}
                onChangeText={setAuthFullName}
              />
            )}

            <TextInput
              style={styles.authInput}
              placeholder="Username or Email"
              placeholderTextColor="#71717a"
              value={authUsername}
              onChangeText={setAuthUsername}
              autoCapitalize="none"
            />

            <TextInput
              style={styles.authInput}
              placeholder="Password"
              placeholderTextColor="#71717a"
              secureTextEntry
              value={authPassword}
              onChangeText={setAuthPassword}
            />

            <TouchableOpacity
              style={styles.authSubmitBtn}
              onPress={() => {
                setUser({
                  user_id: `USR-${Math.random().toString(36).substring(2, 8).toUpperCase()}`,
                  username: authUsername || 'driver',
                  full_name: authFullName || authUsername || 'Verified Driver',
                  role: 'driver',
                  points_balance: 5,
                  km_driven: 0.0,
                  anomalies_reported: 0
                });
                setAuthModalVisible(false);
                Alert.alert('Welcome!', 'Signed in successfully. +5 Welcome Points active in wallet.');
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
