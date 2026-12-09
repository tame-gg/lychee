package platform

import (
	"encoding/xml"
	"io"
	"strings"
	"testing"
)

type parsedTask struct {
	Description string    `xml:"RegistrationInfo>Description"`
	Triggers    *struct{} `xml:"Triggers"`
	UserID      string    `xml:"Principals>Principal>UserId"`
	LogonType   string    `xml:"Principals>Principal>LogonType"`
	RunLevel    string    `xml:"Principals>Principal>RunLevel"`
	Settings    struct {
		AllowStartOnDemand      string
		MultipleInstancesPolicy string
		ExecutionTimeLimit      string
		Enabled                 string
	} `xml:"Settings"`
	Command   string `xml:"Actions>Exec>Command"`
	Arguments string `xml:"Actions>Exec>Arguments"`
}

func parseTask(t *testing.T, doc string) parsedTask {
	t.Helper()
	dec := xml.NewDecoder(strings.NewReader(doc))
	// The declaration says UTF-16, which is what the file on disk is. The Go
	// string is UTF-8, so read it as it is.
	dec.CharsetReader = func(_ string, r io.Reader) (io.Reader, error) { return r, nil }
	var task parsedTask
	if err := dec.Decode(&task); err != nil {
		t.Fatalf("task XML does not parse: %v\n%s", err, doc)
	}
	return task
}

func TestTaskXMLStartsOnlyOnDemand(t *testing.T) {
	const sid = `S-1-5-21-1004336348-1177238915-682003330-1001`
	doc := TaskXML(sid, `C:\Program Files\Lychee\helper\lychee-netd.exe`, `\\.\pipe\lychee-netd-`+sid)

	for _, banned := range []string{"<Triggers", "LogonTrigger", "BootTrigger", "RestartOnFailure", "StartWhenAvailable"} {
		if strings.Contains(doc, banned) {
			t.Errorf("task XML contains %s; the helper must start only when Lychee asks", banned)
		}
	}
	for _, want := range []string{
		"<AllowStartOnDemand>true</AllowStartOnDemand>",
		"<RunLevel>HighestAvailable</RunLevel>",
		"<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
	} {
		if !strings.Contains(doc, want) {
			t.Errorf("task XML lacks %s", want)
		}
	}

	task := parseTask(t, doc)
	if task.Triggers != nil {
		t.Error("task XML has a Triggers element")
	}
	if task.Description != "Starts Lychee's network helper (lychee-netd) when Lychee asks." {
		t.Errorf("description is %q", task.Description)
	}
	if task.UserID != sid || task.LogonType != "InteractiveToken" || task.RunLevel != "HighestAvailable" {
		t.Errorf("principal is %q %q %q", task.UserID, task.LogonType, task.RunLevel)
	}
	if task.Settings.AllowStartOnDemand != "true" || task.Settings.Enabled != "true" {
		t.Errorf("settings are %+v", task.Settings)
	}
}

func TestTaskXMLEscapesValues(t *testing.T) {
	user := `DOMAIN\A&B "<x>"`
	exe := `C:\Users\A&B <x>\lychee-netd.exe`
	control := `\\.\pipe\lychee-netd-"&<>`
	task := parseTask(t, TaskXML(user, exe, control))
	if task.UserID != user {
		t.Errorf("UserId round-trips as %q, want %q", task.UserID, user)
	}
	if task.Command != exe {
		t.Errorf("Command round-trips as %q, want %q", task.Command, exe)
	}
	if want := "serve --control " + control; task.Arguments != want {
		t.Errorf("Arguments round-trip as %q, want %q", task.Arguments, want)
	}
}
