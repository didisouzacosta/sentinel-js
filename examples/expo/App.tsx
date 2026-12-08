import { Sentinel } from '@didisouzacosta/sentinel-expo';
import { StatusBar } from 'expo-status-bar';
import { useState } from 'react';
import { Button, StyleSheet, Text, View } from 'react-native';

// Once, before the first render. DSN, release and storage come from the app config.
const started = Sentinel.start();
Sentinel.setTag('example', 'expo');

function checkout(total: number): number {
	if (total > 100) throw new Error(`Checkout total too high: ${total}`);
	return total;
}

export default function App() {
	const [status, setStatus] = useState(
		started ? 'Started; waiting for consent' : 'Not started (no DSN)',
	);

	return (
		<View style={styles.container}>
			<Text style={styles.title}>Sentinel Expo example</Text>
			<Text testID="status" style={styles.status}>
				{status}
			</Text>
			<Button
				title="Grant consent"
				onPress={() => {
					Sentinel.grantConsent();
					setStatus('Consent granted');
				}}
			/>
			<Button
				title="Send a handled error"
				onPress={() => {
					try {
						checkout(250);
					} catch (error) {
						setStatus(
							`Sent ${Sentinel.capture(error, { tags: { area: 'checkout' } }) || '(nothing)'}`,
						);
					}
				}}
			/>
			<Button
				title="Reject a promise"
				onPress={() => {
					void Promise.reject(new Error('Unhandled rejection from the example'));
					setStatus('Rejected a promise');
				}}
			/>
			<Button
				title="Crash (fatal)"
				onPress={() => {
					setTimeout(() => checkout(999), 0);
				}}
			/>
			<StatusBar style="auto" />
		</View>
	);
}

const styles = StyleSheet.create({
	container: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: 24 },
	title: { fontSize: 20, fontWeight: '600' },
	status: { color: '#555', marginBottom: 12, textAlign: 'center' },
});
