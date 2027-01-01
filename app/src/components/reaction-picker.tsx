import { useState } from "react";
import { KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput } from "react-native";
import { containsEmoji } from "@ai-reply-for-whatsapp/shared";

/** WhatsApp's own quick reactions. */
const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

interface ReactionPickerProps {
  /** My reaction to the message so far; choosing it again removes it. */
  current: string | null;
  onSelect: (emoji: string | null) => void;
  onClose: () => void;
}

export function ReactionPicker({ current, onSelect, onClose }: ReactionPickerProps) {
  const [typing, setTyping] = useState(false);
  // A reaction outside the quick set is shown too, so it can be removed.
  const choices =
    current && !QUICK_REACTIONS.includes(current) ? [...QUICK_REACTIONS, current] : QUICK_REACTIONS;
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        {/* Not accessible itself: that would hide the emoji buttons from VoiceOver. */}
        <Pressable
          style={styles.backdrop}
          onPress={onClose}
          accessible={false}
          accessibilityViewIsModal
          onAccessibilityEscape={onClose}
        >
          <Pressable style={styles.bar} accessible={false}>
            {typing ? (
              <TextInput
                style={styles.input}
                autoFocus
                placeholder="Pick one on the emoji keyboard 🌐"
                placeholderTextColor="#8696a0"
                value=""
                onChangeText={(text) => {
                  if (containsEmoji(text)) onSelect(text.trim());
                }}
              />
            ) : (
              <>
                {choices.map((emoji) => (
                  <Pressable
                    key={emoji}
                    style={[styles.choice, emoji === current && styles.choiceCurrent]}
                    onPress={() => onSelect(emoji === current ? null : emoji)}
                    accessibilityRole="button"
                    accessibilityLabel={emoji === current ? `Remove ${emoji}` : `React with ${emoji}`}
                  >
                    <Text style={styles.emoji}>{emoji}</Text>
                  </Pressable>
                ))}
                <Pressable
                  style={styles.choice}
                  onPress={() => setTyping(true)}
                  accessibilityRole="button"
                  accessibilityLabel="Other emoji"
                >
                  <Text style={styles.more}>+</Text>
                </Pressable>
              </>
            )}
          </Pressable>
        </Pressable>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  backdrop: { flex: 1, backgroundColor: "#000000aa", alignItems: "center", justifyContent: "center" },
  bar: { flexDirection: "row", backgroundColor: "#233138", borderRadius: 26, padding: 6 },
  choice: { width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center" },
  choiceCurrent: { backgroundColor: "#00a884" },
  emoji: { fontSize: 26 },
  more: { color: "#8696a0", fontSize: 26 },
  input: { color: "#e9edef", fontSize: 16, width: 290, height: 42, paddingHorizontal: 12 },
});
