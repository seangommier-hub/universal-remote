import { useRef, useState } from "react";
import { ActivityIndicator, Alert, KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, TouchableOpacity, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Ionicons } from "@expo/vector-icons";
import { theme } from "./theme";
import { adjustPantryQuantityFromScan, createPantryProductFromScan, lookupPantryBarcode } from "../runtime/pantryScan";

// Top-level "Pantry" tab (adr/0375): Sean, directly, "the barcode scanner needs to be on the
// hearth app and pass over to the pi5 and command center" -- scanning on the kiosk (this
// session's earlier Family Command Center change) means walking to the kiosk every time; scanning
// here means a phone in hand while putting groceries away. Placed after Feeder in the tab bar and
// gated by the same PERSONAL_HARDWARE_ENABLED flag (App.tsx) -- Rat Pantry is this specific
// household's own Family Command Center deployment, not something a public-app-store install has
// anything to talk to, same reasoning as the Feeder tab.
//
// Same "recognition, not lookup" posture as the kiosk's own scanner: a barcode this household
// hasn't named yet opens a short form to name it once (never a UPC database guess), and every
// later scan of that code goes straight to a quantity count.

type Step =
  | { kind: "scanning" }
  | { kind: "known"; barcode: string; productName: string; unit: string; balance: number }
  | { kind: "unknown"; barcode: string }
  | { kind: "busy" }
  | { kind: "done"; message: string };

export function PantryTabScreen() {
  const [permission, requestPermission] = useCameraPermissions();
  const [step, setStep] = useState<Step>({ kind: "scanning" });
  const lastScanned = useRef<string | null>(null);
  const lastScanAt = useRef(0);

  function resetToScanning() {
    lastScanned.current = null;
    setStep({ kind: "scanning" });
  }

  async function handleBarcodeScanned(code: string) {
    // Debounced, not a one-shot "disable the camera after first hit": the same code can fire
    // several times a second while the frame holds steady, and after closing the result sheet
    // the camera starts right back up pointed at the same box unless this ignores re-fires.
    const now = Date.now();
    if (code === lastScanned.current && now - lastScanAt.current < 3000) return;
    lastScanned.current = code;
    lastScanAt.current = now;

    setStep({ kind: "busy" });
    const result = await lookupPantryBarcode(code);
    if (result.status === "unreachable") {
      Alert.alert("Can't reach Family Command Center", "Check that this phone is on the home network or has the public address configured, then try again.");
      resetToScanning();
      return;
    }
    if (result.status === "known") {
      setStep({ kind: "known", barcode: code, productName: result.product.name, unit: result.product.defaultUnit, balance: result.balance });
    } else {
      setStep({ kind: "unknown", barcode: code });
    }
  }

  if (!permission) return <View style={styles.container} />;
  if (!permission.granted) {
    return (
      <View style={[styles.container, styles.centered]}>
        <Ionicons name="barcode-outline" size={48} color={theme.textTertiary} />
        <Text style={styles.message}>Hearth needs camera access to scan pantry barcodes.</Text>
        <TouchableOpacity style={styles.primaryButton} onPress={requestPermission}>
          <Text style={styles.primaryButtonText}>Allow camera</Text>
        </TouchableOpacity>
      </View>
    );
  }

  if (step.kind === "scanning" || step.kind === "busy") {
    return (
      <View style={styles.container}>
        <CameraView
          style={StyleSheet.absoluteFill}
          barcodeScannerSettings={{ barcodeTypes: ["upc_a", "upc_e", "ean13", "ean8", "code128", "qr"] }}
          onBarcodeScanned={({ data }) => void handleBarcodeScanned(data)}
        />
        <View style={styles.scanOverlay} pointerEvents="none">
          <View style={styles.scanBox} />
        </View>
        <View style={styles.scanHint}>
          {step.kind === "busy" ? (
            <ActivityIndicator color={theme.accentEnd} />
          ) : (
            <Text style={styles.scanHintText}>Point at a barcode</Text>
          )}
        </View>
      </View>
    );
  }

  if (step.kind === "known") {
    return <KnownItemSheet barcode={step.barcode} productName={step.productName} unit={step.unit} balance={step.balance} onDone={resetToScanning} />;
  }
  if (step.kind === "unknown") {
    return <NameNewItemSheet barcode={step.barcode} onDone={resetToScanning} />;
  }
  return (
    <View style={[styles.container, styles.centered]}>
      <Text style={styles.message}>{step.message}</Text>
      <TouchableOpacity style={styles.primaryButton} onPress={resetToScanning}>
        <Text style={styles.primaryButtonText}>Scan another</Text>
      </TouchableOpacity>
    </View>
  );
}

function KnownItemSheet({ barcode, productName, unit, balance, onDone }: { barcode: string; productName: string; unit: string; balance: number; onDone: () => void }) {
  const [quantity, setQuantity] = useState(String(balance));
  const [saving, setSaving] = useState(false);

  async function save() {
    const parsed = Number(quantity);
    if (!Number.isFinite(parsed) || parsed < 0) {
      Alert.alert("Invalid quantity", "Enter a number of 0 or more.");
      return;
    }
    setSaving(true);
    const result = await adjustPantryQuantityFromScan(barcode, parsed);
    setSaving(false);
    if (result.status === "adjusted") {
      Alert.alert("Saved", `${productName}: ${parsed} ${unit}`);
      onDone();
    } else {
      Alert.alert("Couldn't save", result.status === "error" ? result.message ?? "Try again." : "Family Command Center isn't reachable right now.");
    }
  }

  return (
    <KeyboardAvoidingView style={[styles.container, styles.centered]} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Ionicons name="checkmark-circle" size={40} color={theme.statusOn} />
      <Text style={styles.title}>{productName}</Text>
      <Text style={styles.subtitle}>Currently tracked at {balance} {unit}</Text>
      <TextInput
        value={quantity}
        onChangeText={setQuantity}
        keyboardType="decimal-pad"
        style={styles.input}
        autoFocus
      />
      <TouchableOpacity style={styles.primaryButton} onPress={save} disabled={saving}>
        <Text style={styles.primaryButtonText}>{saving ? "Saving…" : "Save count"}</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={onDone}>
        <Text style={styles.secondaryAction}>Scan another</Text>
      </TouchableOpacity>
    </KeyboardAvoidingView>
  );
}

function NameNewItemSheet({ barcode, onDone }: { barcode: string; onDone: () => void }) {
  const [name, setName] = useState("");
  const [quantity, setQuantity] = useState("");
  const [saving, setSaving] = useState(false);

  async function save() {
    if (!name.trim()) {
      Alert.alert("Name required", "What is this item?");
      return;
    }
    const parsedQuantity = quantity.trim() === "" ? null : Number(quantity);
    if (parsedQuantity != null && (!Number.isFinite(parsedQuantity) || parsedQuantity < 0)) {
      Alert.alert("Invalid quantity", "Enter a number of 0 or more, or leave it blank.");
      return;
    }
    setSaving(true);
    const result = await createPantryProductFromScan({ barcode, name: name.trim(), initialQuantity: parsedQuantity });
    setSaving(false);
    if (result.status === "created") {
      Alert.alert("Added", `${name.trim()} is now in Rat Pantry.`);
      onDone();
    } else {
      Alert.alert("Couldn't add", result.status === "error" ? result.message ?? "Try again." : "Family Command Center isn't reachable right now.");
    }
  }

  return (
    <KeyboardAvoidingView style={[styles.container, styles.centered]} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <Ionicons name="add-circle-outline" size={40} color={theme.accentEnd} />
      <Text style={styles.title}>New item</Text>
      <Text style={styles.subtitle}>This barcode hasn&rsquo;t been added yet -- name it once.</Text>
      <TextInput value={name} onChangeText={setName} placeholder="Item name" placeholderTextColor={theme.textTertiary} style={styles.input} autoFocus />
      <TextInput
        value={quantity}
        onChangeText={setQuantity}
        placeholder="On hand right now (optional)"
        placeholderTextColor={theme.textTertiary}
        keyboardType="decimal-pad"
        style={styles.input}
      />
      <TouchableOpacity style={styles.primaryButton} onPress={save} disabled={saving}>
        <Text style={styles.primaryButtonText}>{saving ? "Adding…" : "Add to Rat Pantry"}</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={onDone}>
        <Text style={styles.secondaryAction}>Scan another</Text>
      </TouchableOpacity>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.background },
  centered: { alignItems: "center", justifyContent: "center", padding: theme.spacing.xl, gap: theme.spacing.md },
  message: { color: theme.textSecondary, fontSize: 16, textAlign: "center" },
  title: { color: theme.textPrimary, fontSize: 22, fontWeight: "700", textAlign: "center" },
  subtitle: { color: theme.textSecondary, fontSize: 14, textAlign: "center" },
  input: {
    width: "100%",
    backgroundColor: theme.surfaceRaised,
    borderColor: theme.border,
    borderWidth: 1,
    borderRadius: theme.radius.md,
    paddingHorizontal: theme.spacing.lg,
    paddingVertical: theme.spacing.md,
    color: theme.textPrimary,
    fontSize: 16,
  },
  primaryButton: {
    backgroundColor: theme.accentEnd,
    borderRadius: theme.radius.md,
    paddingVertical: theme.spacing.md,
    paddingHorizontal: theme.spacing.xl,
    alignItems: "center",
    width: "100%",
  },
  primaryButtonText: { color: theme.background, fontWeight: "700", fontSize: 16 },
  secondaryAction: { color: theme.textTertiary, fontSize: 14, marginTop: theme.spacing.sm },
  scanOverlay: { ...StyleSheet.absoluteFill, alignItems: "center", justifyContent: "center" },
  scanBox: { width: 260, height: 160, borderRadius: theme.radius.lg, borderWidth: 2, borderColor: theme.accentEnd },
  scanHint: { position: "absolute", bottom: 48, width: "100%", alignItems: "center" },
  scanHintText: { color: theme.textPrimary, fontSize: 15, backgroundColor: theme.surfaceOverlay, paddingHorizontal: theme.spacing.lg, paddingVertical: theme.spacing.sm, borderRadius: theme.radius.sm },
});
