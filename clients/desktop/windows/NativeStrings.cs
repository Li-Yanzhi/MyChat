using System.Globalization;
using System.Resources;

// Both executables must work without satellite DLLs, especially the standalone installer.
static class NativeStrings {
    static readonly ResourceManager Strings = new ResourceManager("NativeStrings", typeof(NativeStrings).Assembly);

    public static string Get(string key) {
        var language = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
        return Strings.GetString(language + "." + key, CultureInfo.InvariantCulture)
            ?? Strings.GetString("zh." + key, CultureInfo.InvariantCulture)
            ?? key;
    }
}
