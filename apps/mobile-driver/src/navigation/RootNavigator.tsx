import { realtimeEvents } from '@benbax/shared';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { createNavigationContainerRef, NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { BadgeCheck, Bike, Car, User, Wallet } from 'lucide-react-native';
import { useCallback, useEffect, useRef } from 'react';
import { ActivityIndicator, Alert, AppState, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePushNotifications } from '../hooks/usePushNotifications';
import { ActiveDeliveryScreen } from '../screens/ActiveDeliveryScreen';
import { ActiveTripScreen } from '../screens/ActiveTripScreen';
import { DeliveryDispatchScreen } from '../screens/DeliveryDispatchScreen';
import { DispatchScreen } from '../screens/DispatchScreen';
import { EarningsScreen } from '../screens/EarningsScreen';
import { EditProfileScreen } from '../screens/EditProfileScreen';
import { ForgotPasswordScreen } from '../screens/ForgotPasswordScreen';
import { KycScreen } from '../screens/KycScreen';
import { NewsScreen } from '../screens/NewsScreen';
import { NotificationsScreen } from '../screens/NotificationsScreen';
import { OnboardingFlow } from '../screens/OnboardingFlow';
import { PhoneRequiredScreen } from '../screens/PhoneRequiredScreen';
import { PriorityDetailsScreen } from '../screens/PriorityDetailsScreen';
import { ProfileScreen } from '../screens/ProfileScreen';
import { ResetPasswordScreen } from '../screens/ResetPasswordScreen';
import { ShiftScheduleScreen } from '../screens/ShiftScheduleScreen';
import { SignInScreen } from '../screens/SignInScreen';
import { WalletCheckoutScreen } from '../screens/WalletCheckoutScreen';
import { WalletScreen } from '../screens/WalletScreen';
import { WelcomeScreen } from '../screens/WelcomeScreen';
import { apiRequest } from '../services/api';
import { presentLocalOffer } from '../services/notifications';
import { stripPlusCode } from '../services/placeName';
import { acquireSharedSocket, releaseSharedSocket } from '../services/realtime';
import { setSentryUser } from '../services/sentry';
import { useAuthStore } from '../store/authStore';
import type { DriverOffer, OfferPoint } from '../store/driverStore';
import { useDriverStore } from '../store/driverStore';
import { useRiderStore } from '../store/riderStore';
import { theme } from '../theme/tokens';
import type { MainTabsParamList, RootStackParamList } from './types';

const Stack = createNativeStackNavigator<RootStackParamList>();
const Tabs = createBottomTabNavigator<MainTabsParamList>();
const navigationRef = createNavigationContainerRef<RootStackParamList>();

function toOfferPoint(leg?: {
  label?: string;
  latitude?: string | number | null;
  longitude?: string | number | null;
}): OfferPoint | undefined {
  if (!leg) return undefined;
  const latitude = Number(leg.latitude);
  const longitude = Number(leg.longitude);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  return {
    latitude,
    longitude,
    ...(leg.label ? { label: leg.label } : {}),
  };
}

function goToDispatch() {
  if (navigationRef.isReady()) navigationRef.navigate('MainTabs');
}

type RawRideOffer = {
  id: string;
  tripId: string;
  score?: string | number;
  expiresAt: string;
  trip?: {
    pickupLabel?: string;
    pickupLatitude?: string | number;
    pickupLongitude?: string | number;
    dropoffLabel?: string;
    dropoffLatitude?: string | number;
    dropoffLongitude?: string | number;
    totalFare?: string | number;
    distanceKm?: string | number;
    passenger?: { name?: string };
  };
};

function toDriverOffer(offer: RawRideOffer): DriverOffer {
  const pickup = toOfferPoint({
    ...(offer.trip?.pickupLabel ? { label: offer.trip.pickupLabel } : {}),
    latitude: offer.trip?.pickupLatitude ?? null,
    longitude: offer.trip?.pickupLongitude ?? null,
  });
  const dropoff = toOfferPoint({
    ...(offer.trip?.dropoffLabel ? { label: offer.trip.dropoffLabel } : {}),
    latitude: offer.trip?.dropoffLatitude ?? null,
    longitude: offer.trip?.dropoffLongitude ?? null,
  });
  const fare = Number(offer.trip?.totalFare);
  const tripDistanceKm = Number(offer.trip?.distanceKm);
  return {
    id: offer.id,
    tripId: offer.tripId,
    score: Number(offer.score ?? 0),
    expiresAt: offer.expiresAt,
    ...(offer.trip?.passenger?.name ? { passengerName: offer.trip.passenger.name } : {}),
    ...(pickup ? { pickup } : {}),
    ...(dropoff ? { dropoff } : {}),
    ...(Number.isFinite(fare) && fare > 0 ? { fare } : {}),
    ...(Number.isFinite(tripDistanceKm) && tripDistanceKm > 0 ? { tripDistanceKm } : {}),
  };
}

type RawDeliveryOffer = {
  id: string;
  deliveryId: string;
  score?: string | number;
  expiresAt: string;
  delivery?: {
    pickupLabel?: string;
    pickupLatitude?: string | number;
    pickupLongitude?: string | number;
    dropoffLabel?: string;
    dropoffLatitude?: string | number;
    dropoffLongitude?: string | number;
    /** Decimal columns arrive as strings. */
    totalFare?: string | number;
    riderEarning?: string | number | null;
    distanceKm?: string | number;
    packageSize?: 'SMALL' | 'MEDIUM' | 'LARGE';
    fragile?: boolean;
    customer?: { name?: string };
    payment?: { method?: string } | null;
  };
};

/** A positive amount, or nothing — never shows a rider "GHS NaN" or "GHS 0". */
function positive(value: unknown) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function toDeliveryOffer(offer: RawDeliveryOffer) {
  const d = offer.delivery;
  const pickup = toOfferPoint({
    ...(d?.pickupLabel ? { label: d.pickupLabel } : {}),
    latitude: d?.pickupLatitude ?? null,
    longitude: d?.pickupLongitude ?? null,
  });
  const dropoff = toOfferPoint({
    ...(d?.dropoffLabel ? { label: d.dropoffLabel } : {}),
    latitude: d?.dropoffLatitude ?? null,
    longitude: d?.dropoffLongitude ?? null,
  });
  const riderEarning = positive(d?.riderEarning);
  const customerTotal = positive(d?.totalFare);
  const distanceKm = positive(d?.distanceKm);
  return {
    id: offer.id,
    deliveryId: offer.deliveryId,
    score: Number(offer.score ?? 0),
    expiresAt: offer.expiresAt,
    ...(d?.customer?.name ? { customerName: d.customer.name } : {}),
    ...(pickup ? { pickup } : {}),
    ...(dropoff ? { dropoff } : {}),
    ...(riderEarning != null ? { riderEarning } : {}),
    ...(customerTotal != null ? { customerTotal } : {}),
    ...(distanceKm != null ? { distanceKm } : {}),
    ...(d?.packageSize ? { packageSize: d.packageSize } : {}),
    ...(d?.fragile != null ? { fragile: d.fragile } : {}),
    // No payment record means the rider collects cash, as the API treats it.
    cashOnDelivery: !d?.payment?.method || d.payment.method === 'CASH_ON_DELIVERY',
  };
}

/**
 * Asks the API what the driver should be doing right now — an unfinished trip
 * to resume and/or a pending offer — so nothing is lost when the app was
 * backgrounded, restarted, or missed a socket event.
 */
async function syncDriverRideState() {
  try {
    const current = await apiRequest<{
      activeTrip: { tripId: string } | null;
      pendingOffer: RawRideOffer | null;
    }>('/ride-dispatch/me/current');
    const store = useDriverStore.getState();
    store.setActiveTripId(current.activeTrip?.tripId ?? null);
    if (current.pendingOffer) {
      if (store.currentOffer?.id !== current.pendingOffer.id) {
        store.setCurrentOffer(toDriverOffer(current.pendingOffer));
      }
    } else if (store.currentOffer && new Date(store.currentOffer.expiresAt) < new Date()) {
      store.setCurrentOffer(null);
    }
  } catch {
    // Older API or offline: the socket stream still delivers new offers.
  }
}

function DriverRealtimeBridge({ enabled }: { enabled: boolean }) {
  const setCurrentRideOffer = useDriverStore((state) => state.setCurrentOffer);
  const setActiveTripId = useDriverStore((state) => state.setActiveTripId);
  const setCurrentDeliveryOffer = useRiderStore((state) => state.setCurrentOffer);

  // Register the Expo push token once authenticated and route taps to Dispatch.
  usePushNotifications({
    enabled,
    onNotificationResponse: () => {
      goToDispatch();
      void syncDriverRideState();
    },
  });

  useEffect(() => {
    if (!enabled) return;
    void syncDriverRideState();
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') void syncDriverRideState();
    });
    return () => appState.remove();
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    const socket = acquireSharedSocket();
    type Handler = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any
    const handlers: Array<[string, Handler]> = [];
    const on = (event: string, handler: Handler) => {
      socket.on(event, handler);
      handlers.push([event, handler]);
    };

    on(realtimeEvents.driverOffer, (offer: RawRideOffer) => {
      const next = toDriverOffer(offer);
      setCurrentRideOffer(next);
      // A Plus Code in a push notification tells the driver nothing — leave
      // the location out entirely rather than showing "at Q2X5+W2R".
      const pickupName = stripPlusCode(next.pickup?.label);
      const where = pickupName ? ` at ${pickupName}` : '';
      const fare = next.fare != null ? ` · GHS ${next.fare.toFixed(2)}` : '';
      void presentLocalOffer({
        title: 'New ride request',
        body: `A passenger${where} is waiting${fare}. Tap to accept.`,
        data: { type: 'ride-offer', tripId: offer.tripId },
      });
      Alert.alert('New ride request', `A passenger${where} is waiting${fare}.`, [
        {
          text: 'View',
          onPress: goToDispatch,
        },
        { text: 'Later', style: 'cancel' },
      ]);
    });
    // The offer timed out (or the passenger cancelled / another driver took
    // the ride): drop the Accept card so it can't be tapped in vain.
    on(realtimeEvents.driverOfferExpired, (payload: { assignmentId?: string }) => {
      const offer = useDriverStore.getState().currentOffer;
      if (offer && offer.id === payload?.assignmentId) setCurrentRideOffer(null);
    });
    on(realtimeEvents.rideClosed, (payload: { tripId?: string; driverId?: string }) => {
      const offer = useDriverStore.getState().currentOffer;
      if (offer && offer.tripId === payload?.tripId) setCurrentRideOffer(null);
    });
    on(realtimeEvents.riderOffer, (offer: RawDeliveryOffer) => {
      const next = toDeliveryOffer(offer);
      setCurrentDeliveryOffer(next);
      // Lead with what the job pays — it is what a rider decides on.
      const pays =
        next.riderEarning != null ? `You earn GHS ${next.riderEarning.toFixed(2)}. ` : '';
      void presentLocalOffer({
        title: 'New delivery offer',
        body: `${pays}A nearby customer delivery is waiting. Tap to accept or reject.`,
        data: { type: 'delivery-offer', deliveryId: offer.deliveryId },
      });
      Alert.alert(
        'New delivery offer',
        `${pays}A nearby customer delivery is waiting. Open Delivery Dispatch to accept or reject.`,
        [
          {
            text: 'View',
            onPress: goToDispatch,
          },
          { text: 'Later', style: 'cancel' },
        ]
      );
    });
    on(realtimeEvents.clientRegistered, (client: { name?: string }) => {
      void presentLocalOffer({
        title: 'New passenger on Benbax',
        body: client?.name
          ? `${client.name} just joined. More riders means more trips.`
          : 'A new passenger just joined. More riders means more trips.',
        data: { type: 'client-registered' },
      });
    });
    // Sent only to the driver who won the ride.
    on(realtimeEvents.rideAssigned, (assignment: { tripId?: string; status?: string }) => {
      if (!assignment.tripId) return;
      setCurrentRideOffer(null);
      if (assignment.status === 'ACCEPTED') setActiveTripId(assignment.tripId);
    });
    on(realtimeEvents.deliveryAssigned, (assignment) => {
      if (assignment.deliveryId) setCurrentDeliveryOffer(null);
    });
    // Missed events while disconnected: resync on every reconnect.
    on('connect', () => void syncDriverRideState());

    return () => {
      handlers.forEach(([event, handler]) => socket.off(event, handler));
      releaseSharedSocket();
    };
  }, [enabled, setActiveTripId, setCurrentDeliveryOffer, setCurrentRideOffer]);

  return null;
}

function MainTabs() {
  const insets = useSafeAreaInsets();
  const bottomInset = Math.max(insets.bottom, 10);

  return (
    <Tabs.Navigator
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: theme.colors.primary,
        tabBarInactiveTintColor: theme.colors.muted,
        tabBarStyle: {
          borderTopColor: theme.colors.border,
          height: 58 + bottomInset,
          paddingBottom: bottomInset,
          paddingTop: 8,
        },
      }}
    >
      <Tabs.Screen
        name="RideDispatch"
        component={DispatchScreen}
        options={{ title: 'Rides', tabBarIcon: ({ color }) => <Car size={20} color={color} /> }}
      />
      <Tabs.Screen
        name="DeliveryDispatch"
        component={DeliveryDispatchScreen}
        options={{
          title: 'Deliveries',
          tabBarIcon: ({ color }) => <Bike size={20} color={color} />,
        }}
      />
      <Tabs.Screen
        name="Earnings"
        component={EarningsScreen}
        options={{ tabBarIcon: ({ color }) => <Wallet size={20} color={color} /> }}
      />
      <Tabs.Screen
        name="KYC"
        component={KycScreen}
        options={{ tabBarIcon: ({ color }) => <BadgeCheck size={20} color={color} /> }}
      />
      <Tabs.Screen
        name="Profile"
        component={ProfileScreen}
        options={{ tabBarIcon: ({ color }) => <User size={20} color={color} /> }}
      />
    </Tabs.Navigator>
  );
}

/** Wraps OnboardingFlow and handles redirect to MainTabs when onboarding is complete. */
function OnboardingFlowWrapper({ navigation }: any) {
  const onboardingComplete = useAuthStore((s) => s.onboardingComplete);
  const hasRedirected = useRef(false);

  const handleComplete = useCallback(() => {
    hasRedirected.current = true;
    navigation.reset({
      index: 0,
      routes: [{ name: 'MainTabs' }],
    });
  }, [navigation]);

  // If onboarding is already complete (e.g. returning user), redirect immediately
  useEffect(() => {
    if (onboardingComplete && !hasRedirected.current) {
      hasRedirected.current = true;
      navigation.reset({
        index: 0,
        routes: [{ name: 'MainTabs' }],
      });
    }
  }, [onboardingComplete, navigation]);

  if (onboardingComplete) return null;

  return <OnboardingFlow onComplete={handleComplete} />;
}

export function RootNavigator() {
  const { user, isHydrating, hydrate, hasSeenWelcome } = useAuthStore();
  const hydratePreferences = useDriverStore((s) => s.hydratePreferences);

  useEffect(() => {
    hydrate();
  }, [hydrate]);

  useEffect(() => {
    setSentryUser(user ? { id: user.id, ...(user.phone ? { phone: user.phone } : {}) } : null);
    if (user) {
      hydratePreferences();
    }
  }, [user, hydratePreferences]);

  if (isHydrating) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: 'center',
          justifyContent: 'center',
          backgroundColor: theme.colors.canvas,
        }}
      >
        <ActivityIndicator color={theme.colors.primary} />
      </View>
    );
  }

  // A Google sign-up arrives with no phone number, and a driver nobody can
  // call is not one we can send to a passenger. Collected before anything
  // else, including going online.
  if (user?.needsPhone) {
    return <PhoneRequiredScreen />;
  }

  return (
    <NavigationContainer ref={navigationRef}>
      <DriverRealtimeBridge enabled={Boolean(user)} />
      <Stack.Navigator screenOptions={{ headerShown: false }}>
        {user ? (
          <>
            {/* Always render OnboardingFlow — the wrapper handles showing/hiding */}
            <Stack.Screen name="OnboardingFlow" component={OnboardingFlowWrapper} />
            <Stack.Screen name="MainTabs" component={MainTabs} />
            <Stack.Screen name="ActiveTrip" component={ActiveTripScreen} />
            <Stack.Screen name="ActiveDelivery" component={ActiveDeliveryScreen} />
            <Stack.Screen name="WalletCheckout" component={WalletCheckoutScreen} />
            <Stack.Screen name="EditProfile" component={EditProfileScreen} />
            <Stack.Screen name="Wallet" component={WalletScreen} />
            <Stack.Screen name="PriorityDetails" component={PriorityDetailsScreen} />
            <Stack.Screen name="ShiftSchedule" component={ShiftScheduleScreen} />
            <Stack.Screen name="News" component={NewsScreen} />
            <Stack.Screen name="Notifications" component={NotificationsScreen} />
          </>
        ) : (
          <Stack.Group screenOptions={{ headerShown: false }}>
            {!hasSeenWelcome ? <Stack.Screen name="Welcome" component={WelcomeScreen} /> : null}
            <Stack.Screen name="SignIn" component={SignInScreen} />
            <Stack.Screen name="ForgotPassword" component={ForgotPasswordScreen} />
            <Stack.Screen name="ResetPassword" component={ResetPasswordScreen} />
          </Stack.Group>
        )}
      </Stack.Navigator>
    </NavigationContainer>
  );
}
