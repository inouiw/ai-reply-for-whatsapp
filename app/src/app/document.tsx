import { useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, Share, StyleSheet, Text, View } from "react-native";
import { Stack, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { WebView } from "react-native-webview";
import { fetchDocument, isPlainText, isPreviewable, readTextPreview } from "../api/documents";

export default function DocumentScreen() {
  const { url, name } = useLocalSearchParams<{ url: string; name: string }>();
  const { data, error } = useQuery({
    queryKey: ["document", url],
    queryFn: async () => {
      const file = await fetchDocument(url, name);
      return { file, text: isPlainText(file) ? await readTextPreview(file) : null };
    },
    // iOS may purge the cache directory, so look at the file system on every open.
    gcTime: 0,
  });
  const file = data?.file;
  const text = data?.text ?? null;
  const [previewFailed, setPreviewFailed] = useState(false);

  const share = () => {
    if (file) void Share.share({ url: file.uri });
  };

  return (
    <View style={styles.container}>
      <Stack.Screen
        options={{
          title: name,
          headerRight: file
            ? () => (
                <Pressable onPress={share} hitSlop={10} accessibilityRole="button">
                  <Text style={styles.share}>Share</Text>
                </Pressable>
              )
            : undefined,
        }}
      />
      {error ? (
        <View style={styles.center}>
          <Text style={styles.error}>Cannot load the document.{"\n"}{String(error)}</Text>
        </View>
      ) : !file ? (
        <View style={styles.center}>
          <ActivityIndicator color="#00a884" />
        </View>
      ) : text !== null ? (
        <ScrollView contentContainerStyle={styles.textContent}>
          <Text style={styles.text} selectable>
            {text}
          </Text>
        </ScrollView>
      ) : isPreviewable(file) && !previewFailed ? (
        <WebView
          style={styles.preview}
          source={{ uri: file.uri }}
          originWhitelist={["file://*"]}
          allowingReadAccessToURL={file.parentDirectory.uri}
          // The file comes from whoever wrote the message.
          javaScriptEnabled={false}
          startInLoadingState
          renderLoading={() => (
            <View style={[StyleSheet.absoluteFill, styles.center, styles.loading]}>
              <ActivityIndicator color="#00a884" />
            </View>
          )}
          onError={() => setPreviewFailed(true)}
        />
      ) : (
        <View style={styles.center}>
          <Text style={styles.hint}>No preview for this file type.</Text>
          <Pressable style={styles.button} onPress={share} accessibilityRole="button">
            <Text style={styles.buttonText}>Open in another app</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#0b141a" },
  preview: { flex: 1, backgroundColor: "#ffffff" },
  textContent: { padding: 14 },
  text: { color: "#e9edef", fontSize: 15 },
  center: { flex: 1, alignItems: "center", justifyContent: "center", padding: 40, gap: 16 },
  loading: { backgroundColor: "#0b141a" },
  share: { color: "#00a884", fontSize: 16, fontWeight: "600", paddingHorizontal: 8 },
  hint: { color: "#8696a0", fontSize: 15 },
  error: { color: "#f28b82", textAlign: "center", lineHeight: 22 },
  button: { backgroundColor: "#00a884", borderRadius: 20, paddingHorizontal: 18, paddingVertical: 10 },
  buttonText: { color: "#0b141a", fontWeight: "700" },
});
