package com.qwenaudio.agent;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle state) {
        registerPlugin(LanTlsPlugin.class);
        super.onCreate(state);
    }
}
