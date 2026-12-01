package com.apkstart.demo;

import android.app.Activity;
import android.os.Bundle;
import android.view.Gravity;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * 夹具用的最小 Activity。
 *
 * 存在的意义：验证「adb install + am start -n <component>」这条链路真的能
 * 把界面拉起来 —— 只解析清单、不真跑一次，是测不出启动是否成功的。
 */
public class MainActivity extends Activity {
    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setPadding(48, 48, 48, 48);

        TextView title = new TextView(this);
        title.setText("ApkStart Demo");
        title.setTextSize(28);
        title.setGravity(Gravity.CENTER);

        TextView body = new TextView(this);
        body.setText("看到这段文字，说明\nadb install + am start 全链路正常。\n\n包名: " + getPackageName());
        body.setTextSize(16);
        body.setGravity(Gravity.CENTER);
        body.setPadding(0, 32, 0, 0);

        root.addView(title);
        root.addView(body);
        setContentView(root);
    }
}
