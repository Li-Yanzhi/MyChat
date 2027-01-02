# Run after building both Release projects. No installer or window is launched.
param([string]$Root = "$PSScriptRoot\..\..\..\clients\desktop\windows")
$ErrorActionPreference = 'Stop'
$original = [Globalization.CultureInfo]::CurrentUICulture
try {
    foreach ($file in 'bin\Release\net48\MyChat.exe', 'setup\bin\Release\net48\MyChat-Setup.exe') {
        $assembly = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Resolve-Path "$Root\$file")))
        $get = $assembly.GetType('NativeStrings').GetMethod('Get')
        $catalog = [xml](Get-Content -Raw -Encoding UTF8 "$Root\NativeStrings.resx")
        foreach ($culture in 'en-GB', 'zh-TW', 'fr-FR') {
            [Globalization.CultureInfo]::CurrentUICulture = $culture
            $language = if ($culture -eq 'en-GB') { 'en' } else { 'zh' }
            foreach ($key in 'menu.chat', 'capture.hint', 'webViewLanguage', 'setup.install', 'setup.uninstall') {
                $expected = $catalog.SelectSingleNode("/root/data[@name='$language.$key']/value").InnerText
                if (!$expected -or $get.Invoke($null, @($key)) -cne $expected) {
                    throw "$file failed to resolve $key for $culture"
                }
            }
        }
    }
} finally {
    [Globalization.CultureInfo]::CurrentUICulture = $original
}
Write-Output 'PASS Windows app and standalone installer UI languages and Chinese fallback'
