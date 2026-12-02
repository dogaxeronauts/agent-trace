export function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}
